// ─── BrowserQueue Durable Object ─────────────────────────────────────────────
// CF Browser Rendering 동시 세션을 MAX_CONCURRENT(2)로 제한.
// 초과 요청은 최대 MAX_WAIT_MS(30s) 큐 대기, 초과 시 503 반환.

const MAX_CONCURRENT = 2;
const MAX_WAIT_MS = 30_000;
// 슬롯 임대 만료: 요청이 중단돼 release가 호출되지 않아도 이 시간 뒤 자동 반환 (슬롯 누수 방지)
const LEASE_TTL_MS = 60_000;

export class BrowserQueue {
  private active = 0;
  private readonly leases = new Map<string, ReturnType<typeof setTimeout>>();
  // API 키(해시)당 동시 1건 (대기열 포함): 한 키로 슬롯을 독점하는 DoS 방지
  private counts: { day: string; c: Record<string, number> } | null = null;
  private readonly busyOwners = new Set<string>();
  private readonly leaseOwner = new Map<string, string>();
  private readonly queue: Array<{
    resolve: () => void;
    reject: (r: string) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private readonly state: any) {}

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/incr") {
      // 원자적 일일 카운터 (KV는 비원자·지연 일관성이라 비용 상한 용도로 부적합). 인스턴스 이름별로 독립.
      const key = (searchParams.get("key") ?? "").slice(0, 200);
      const max = parseInt(searchParams.get("max") ?? "0", 10);
      const day = new Date().toISOString().slice(0, 10);
      if (!key || !(max > 0)) return new Response("bad request", { status: 400 });
      const store = this.state.storage;
      // 최초 1회만 저장소에서 읽고, 이후 판정·증가는 await 없이 동기로 처리한다 (경합 불가)
      if (!this.counts) {
        const saved = ((await store.get("counts")) as { day: string; c: Record<string, number> } | undefined);
        if (!this.counts) this.counts = saved ?? { day, c: {} };
      }
      if (this.counts.day !== day) this.counts = { day, c: {} };
      const cur = this.counts.c[key] ?? 0;
      if (cur >= max) {
        return new Response(JSON.stringify({ ok: false, count: cur }), { status: 429, headers: { "Content-Type": "application/json" } });
      }
      this.counts.c[key] = cur + 1;
      await store.put("counts", this.counts);
      return new Response(JSON.stringify({ ok: true, count: cur + 1 }), { headers: { "Content-Type": "application/json" } });
    }
    if (pathname === "/acquire") {
      const owner = (searchParams.get("owner") ?? "").slice(0, 64);
      if (owner && this.busyOwners.has(owner)) {
        return new Response(JSON.stringify({ error: "Only one concurrent browser check per API key.", retry_after_ms: 5_000 }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (owner) this.busyOwners.add(owner);
      try {
        await this._acquire();
        const lease = crypto.randomUUID();
        if (owner) this.leaseOwner.set(lease, owner);
        this.leases.set(lease, setTimeout(() => {
          if (this.leases.delete(lease)) this._freeLease(lease);
        }, LEASE_TTL_MS));
        return new Response(lease);
      } catch (reason) {
        if (owner) this.busyOwners.delete(owner);
        return new Response(JSON.stringify({ error: reason, retry_after_ms: MAX_WAIT_MS }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    if (pathname === "/release") {
      // 임대 id가 있으면 한 번만 반환(중복 release·만료 후 release 무시). id 없는 구형 호출은 하위호환으로 허용.
      const lease = searchParams.get("lease");
      if (lease) {
        const timer = this.leases.get(lease);
        if (timer === undefined) return new Response("ok");
        clearTimeout(timer);
        this.leases.delete(lease);
        this._freeLease(lease);
        return new Response("ok");
      }
      this._release();
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  }

  private _freeLease(lease: string): void {
    const owner = this.leaseOwner.get(lease);
    if (owner) {
      this.leaseOwner.delete(lease);
      this.busyOwners.delete(owner);
    }
    this._release();
  }

  private _acquire(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.active < MAX_CONCURRENT) {
        this.active++;
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((e) => e.timer === timer);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject("Browser queue timeout (30s)");
      }, MAX_WAIT_MS);
      this.queue.push({ resolve, reject, timer });
    });
  }

  private _release(): void {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      clearTimeout(next.timer);
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}
