import { useEffect, useMemo, useState } from 'react';
import {
  Bike,
  CheckCircle2,
  Clock,
  MessageSquare,
  Package,
  RefreshCw,
  ShieldCheck,
  Store,
  User,
} from 'lucide-react';
import {
  Actor,
  apiRequest,
  createOrderStream,
  EtaBreakdown,
  OrderRecord,
  SupportReply,
} from './api';

interface LiveEvent {
  type: string;
  status?: string;
  timestamp?: string;
  lat?: number;
  lng?: number;
  eta?: EtaBreakdown;
}

const STATUS_BADGE: Record<string, string> = {
  PLACED: 'bg-slate-700 text-slate-200',
  PAID: 'bg-sky-900/70 text-sky-300 border border-sky-700',
  ACCEPTED: 'bg-indigo-900/70 text-indigo-300 border border-indigo-700',
  READY: 'bg-amber-900/70 text-amber-300 border border-amber-700',
  PICKED_UP: 'bg-purple-900/70 text-purple-300 border border-purple-700',
  DELIVERED: 'bg-emerald-900/70 text-emerald-300 border border-emerald-700',
  CANCELLED: 'bg-rose-900/70 text-rose-300 border border-rose-700',
};

export default function App() {
  const [actors, setActors] = useState<Actor[]>([]);
  const [activeActorId, setActiveActorId] = useState<string>('');
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [liveEvents, setLiveEvents] = useState<LiveEvent[]>([]);
  const [eta, setEta] = useState<EtaBreakdown | null>(null);
  const [supportQuestion, setSupportQuestion] = useState('Where is my order?');
  const [supportReply, setSupportReply] = useState<SupportReply | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const activeActor = useMemo(
    () => actors.find((a) => a.id === activeActorId) ?? null,
    [actors, activeActorId],
  );

  const loadActors = async () => {
    try {
      setErrorMsg('');
      const list = await apiRequest<Actor[]>('/api/eval/actors');
      setActors(list);
      if (list.length > 0 && !activeActorId) {
        setActiveActorId(list[0].id);
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const provisionDemoActors = async () => {
    try {
      setBusy(true);
      setErrorMsg('');
      await apiRequest('/api/eval/actors', {
        method: 'POST',
        body: JSON.stringify({ customers: 1, restaurants: 1, riders: 2, admins: 1 }),
      });
      await loadActors();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loadOrders = async (actor: Actor | null) => {
    if (!actor) return;
    try {
      const data = await apiRequest<OrderRecord[]>('/api/orders', {}, actor.accessToken);
      setOrders(data);
      if (data.length > 0 && (!selectedOrderId || !data.some((o) => o.id === selectedOrderId))) {
        setSelectedOrderId(data[0].id);
      } else if (data.length === 0) {
        setSelectedOrderId('');
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  useEffect(() => {
    loadActors();
  }, []);

  useEffect(() => {
    loadOrders(activeActor);
  }, [activeActor]);

  useEffect(() => {
    if (!selectedOrderId || !activeActor) return;
    setLiveEvents([]);
    setEta(null);
    setSupportReply(null);
    const es = createOrderStream(selectedOrderId, activeActor.accessToken);

    es.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(msg.data) as LiveEvent;
        if (parsed.eta) setEta(parsed.eta);
        setLiveEvents((prev) => [parsed, ...prev].slice(0, 30));
        loadOrders(activeActor);
      } catch {
        // ignore malformed heartbeat
      }
    };

    return () => {
      es.close();
    };
  }, [selectedOrderId, activeActor?.id]);

  const createDemoOrder = async () => {
    if (!activeActor || activeActor.role !== 'CUSTOMER') return;
    const restaurant = actors.find((a) => a.role === 'RESTAURANT' && a.restaurantId);
    if (!restaurant?.restaurantId) {
      setErrorMsg('No restaurant actor available. Click Provision Demo Actors first.');
      return;
    }

    try {
      setBusy(true);
      setErrorMsg('');
      const created = await apiRequest<OrderRecord>(
        '/api/orders',
        {
          method: 'POST',
          headers: { 'Idempotency-Key': `ui-${Date.now()}` },
          body: JSON.stringify({
            restaurantId: restaurant.restaurantId,
            items: [{ name: 'Tomato Woodfire Pizza', quantity: 1, unitPriceCents: 1499 }],
            deliveryLat: 12.9816,
            deliveryLng: 77.6046,
          }),
        },
        activeActor.accessToken,
      );
      setSelectedOrderId(created.id);
      await loadOrders(activeActor);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const triggerOrderAction = async (orderId: string, action: string) => {
    if (!activeActor) return;
    try {
      setBusy(true);
      setErrorMsg('');
      await apiRequest(`/api/orders/${orderId}/${action}`, { method: 'POST', body: '{}' }, activeActor.accessToken);
      await loadOrders(activeActor);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const askSupport = async () => {
    if (!activeActor || !selectedOrderId) return;
    try {
      setBusy(true);
      setErrorMsg('');
      const res = await apiRequest<SupportReply>(
        '/api/support/ask',
        {
          method: 'POST',
          body: JSON.stringify({ orderId: selectedOrderId, question: supportQuestion }),
        },
        activeActor.accessToken,
      );
      setSupportReply(res);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-rose-400">
              Tomato Live
            </h1>
            <p className="text-sm text-slate-400">
              Real-time Dispatch, Atomic Assignment &amp; SSE Order Tracking
            </p>
          </div>
          <div className="flex items-center gap-3">
            <select
              value={activeActorId}
              onChange={(e) => setActiveActorId(e.target.value)}
              className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm"
            >
              {actors.map((a) => (
                <option key={a.id} value={a.id}>
                  [{a.role}] {a.name}
                </option>
              ))}
            </select>
            <button
              onClick={provisionDemoActors}
              disabled={busy}
              className="inline-flex items-center gap-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
            >
              <RefreshCw className="w-4 h-4" />
              Provision Demo Actors
            </button>
          </div>
        </header>

        {errorMsg && (
          <div className="bg-rose-950/60 border border-rose-700 text-rose-200 px-4 py-3 rounded-lg text-sm">
            {errorMsg}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left: Orders List */}
          <section className="lg:col-span-2 bg-slate-900/70 border border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-lg flex items-center gap-2">
                <Package className="w-5 h-5 text-rose-400" />
                Orders ({orders.length})
              </h2>
              {activeActor?.role === 'CUSTOMER' && (
                <button
                  onClick={createDemoOrder}
                  disabled={busy}
                  className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium px-3 py-1.5 rounded-lg"
                >
                  + Place Demo Order
                </button>
              )}
            </div>

            <div className="space-y-3">
              {orders.length === 0 ? (
                <p className="text-sm text-slate-500">
                  No orders visible for this actor yet.
                </p>
              ) : (
                orders.map((order) => (
                  <div
                    key={order.id}
                    onClick={() => setSelectedOrderId(order.id)}
                    className={`p-4 rounded-lg border cursor-pointer transition ${
                      selectedOrderId === order.id
                        ? 'bg-slate-800/80 border-rose-500'
                        : 'bg-slate-900 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium">
                          {order.restaurant?.name ?? 'Restaurant'} • \$
                          {(order.totalCents / 100).toFixed(2)}
                        </p>
                        <p className="text-xs text-slate-400 font-mono">{order.id}</p>
                      </div>
                      <span
                        className={`text-xs font-semibold px-2.5 py-1 rounded-full ${
                          STATUS_BADGE[order.status] ?? 'bg-slate-800'
                        }`}
                      >
                        {order.status}
                      </span>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      {activeActor?.role === 'RESTAURANT' && order.status === 'PAID' && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerOrderAction(order.id, 'accept');
                          }}
                          className="text-xs bg-indigo-600 hover:bg-indigo-500 px-2.5 py-1 rounded"
                        >
                          <Store className="w-3 h-3 inline mr-1" /> Accept
                        </button>
                      )}
                      {activeActor?.role === 'RESTAURANT' && order.status === 'ACCEPTED' && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerOrderAction(order.id, 'ready');
                          }}
                          className="text-xs bg-amber-600 hover:bg-amber-500 px-2.5 py-1 rounded"
                        >
                          Mark READY
                        </button>
                      )}
                      {activeActor?.role === 'RIDER' && order.status === 'READY' && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerOrderAction(order.id, 'pickup');
                          }}
                          className="text-xs bg-purple-600 hover:bg-purple-500 px-2.5 py-1 rounded"
                        >
                          <Bike className="w-3 h-3 inline mr-1" /> Pick Up
                        </button>
                      )}
                      {activeActor?.role === 'RIDER' && order.status === 'PICKED_UP' && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerOrderAction(order.id, 'deliver');
                          }}
                          className="text-xs bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1 rounded"
                        >
                          <CheckCircle2 className="w-3 h-3 inline mr-1" /> Deliver
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* Right: Live SSE Feed, ETA & AI Support */}
          <aside className="space-y-6">
            <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-5 space-y-3">
              <h2 className="font-semibold text-base flex items-center gap-2">
                <Clock className="w-4 h-4 text-amber-400" />
                Live SSE &amp; ETA
              </h2>
              {eta ? (
                <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-3 text-sm space-y-1">
                  <p className="text-lg font-bold text-emerald-400">
                    ETA: {eta.etaMinutes} min
                  </p>
                  <p className="text-xs text-slate-400">
                    Prep left: {eta.prepLeftMinutes}m • Kitchen→Customer:{' '}
                    {eta.restaurantToCustomerMinutes}m
                  </p>
                </div>
              ) : (
                <p className="text-xs text-slate-500">Select an order to connect to SSE.</p>
              )}

              <div className="max-h-56 overflow-y-auto space-y-2">
                {liveEvents.map((ev, i) => (
                  <div
                    key={i}
                    className="text-xs bg-slate-950 border border-slate-800 rounded p-2 font-mono"
                  >
                    <span className="text-rose-400">{ev.type}</span>
                    {ev.status && <span className="text-slate-300"> • {ev.status}</span>}
                    {ev.lat != null && (
                      <span className="text-sky-400">
                        {' '}
                        ({ev.lat.toFixed(4)}, {ev.lng?.toFixed(4)})
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {activeActor?.role === 'CUSTOMER' && (
              <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-5 space-y-3">
                <h2 className="font-semibold text-base flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-sky-400" />
                  AI Order Support
                </h2>
                <div className="flex gap-2">
                  <input
                    value={supportQuestion}
                    onChange={(e) => setSupportQuestion(e.target.value)}
                    className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-sm"
                    placeholder="Ask about your order..."
                  />
                  <button
                    onClick={askSupport}
                    disabled={busy || !selectedOrderId}
                    className="bg-sky-600 hover:bg-sky-500 disabled:opacity-50 px-3 py-1.5 rounded-lg text-sm font-medium"
                  >
                    Ask
                  </button>
                </div>
                {supportReply && (
                  <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs space-y-1.5">
                    <div className="flex items-center justify-between text-slate-400">
                      <span>Status: {supportReply.status}</span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-amber-300">
                        {supportReply.delayReason}
                      </span>
                    </div>
                    <p className="text-slate-200 text-sm">{supportReply.reply}</p>
                  </div>
                )}
              </div>
            )}

            <div className="bg-slate-900/40 border border-slate-800 rounded-xl p-4 text-xs text-slate-400 space-y-1">
              <p className="font-medium text-slate-300 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                Active Actor Context
              </p>
              <p className="flex items-center gap-1.5">
                <User className="w-3.5 h-3.5" />
                {activeActor ? `${activeActor.name} (${activeActor.role})` : 'None'}
              </p>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
