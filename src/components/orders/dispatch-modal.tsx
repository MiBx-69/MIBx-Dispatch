"use client";

import { buildItemDescription } from "@/lib/pathao/item-description";
import { useState, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { X, Truck, MapPin, Package, DollarSign, Weight, AlertTriangle, CheckCircle2, RotateCw } from "lucide-react";
import type { Order } from "@/types/database";
import { analyzeCustomerRisk } from "@/lib/risk-analytics";
import {
  getInitialStoreId,
  resolveDefaultStoreId,
  recordStoreUsage,
  getMostFrequentStoreId,
  type PathaoStore,
} from "@/lib/pickup-store-preference";

interface City { city_id: number; city_name: string; }
interface Zone { zone_id: number; zone_name: string; }
interface Area { area_id: number; area_name: string; }
type Store = PathaoStore;

interface DispatchModalProps {
  order: Order;
  storeId?: number | null;
  onClose: () => void;
  onSuccess: () => void;
}

export function DispatchModal({ order, storeId, onClose, onSuccess }: DispatchModalProps) {
  const lineItems = (order.line_items as any[]) || [];
  const shippingAddr = order.shipping_address as any;

  const [cities, setCities] = useState<City[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const [areas, setAreas] = useState<Area[]>([]);
  const [stores, setStores] = useState<Store[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingLocations, setLoadingLocations] = useState(true);

  const [form, setForm] = useState({
    store_id: getInitialStoreId(storeId),
    recipient_name: order.customer_name || shippingAddr?.name || "",
    recipient_phone: order.customer_phone || shippingAddr?.phone || "",
    recipient_address: shippingAddr?.address1 || "",
    recipient_city: "",
    recipient_zone: "",
    recipient_area: "",
    delivery_type: "48",    // 48=Normal, 12=On-demand
    item_type: "2",          // 2=Parcel
    item_quantity: String(lineItems.reduce((s: number, i: any) => s + (i.quantity || 1), 0) || 1),
    item_weight: "0.5",
    amount_to_collect: (order.financial_status || "").toLowerCase() === "paid"
      ? "0"
      : String(order.cod_amount !== undefined && order.cod_amount !== null ? order.cod_amount : (order.total_price || 0)),
    item_description: buildItemDescription(lineItems),
    special_instruction: order.note || "",
  });

  // Load cities and stores
  useEffect(() => {
    const cachedCities = localStorage.getItem("pathao_cities_cache");
    if (cachedCities) {
      setCities(JSON.parse(cachedCities));
      setLoadingLocations(false);
    }

    fetch("/api/pathao/cities")
      .then((r) => r.json())
      .then((d) => {
        const list = d.cities || [];
        setCities(list);
        localStorage.setItem("pathao_cities_cache", JSON.stringify(list));
        setLoadingLocations(false);
      })
      .catch(() => setLoadingLocations(false));

    const cachedStores = localStorage.getItem("pathao_stores_cache");
    const cachedDefaultStoreId = localStorage.getItem("pathao_default_store_id");
    if (cachedStores) {
      const list = JSON.parse(cachedStores);
      setStores(list);
      setForm((f) => ({
        ...f,
        store_id: resolveDefaultStoreId({
          stores: list,
          propStoreId: storeId || (cachedDefaultStoreId ? Number(cachedDefaultStoreId) : undefined),
          currentValue: f.store_id,
        }),
      }));
    }

    fetch("/api/pathao/stores")
      .then((r) => r.json())
      .then((d) => {
        const list: Store[] = d.stores || [];
        setStores(list);
        localStorage.setItem("pathao_stores_cache", JSON.stringify(list));
        if (d.default_store_id) {
          localStorage.setItem("pathao_default_store_id", String(d.default_store_id));
        }
        setForm((f) => {
          const resolved = resolveDefaultStoreId({
            stores: list,
            propStoreId: storeId || d.default_store_id,
            currentValue: f.store_id,
          });
          return { ...f, store_id: resolved };
        });
      });
  }, [storeId]);

  // Load zones when city changes
  useEffect(() => {
    if (!form.recipient_city) { setZones([]); setAreas([]); return; }
    fetch(`/api/pathao/zones?city_id=${form.recipient_city}`)
      .then((r) => r.json())
      .then((d) => setZones(d.zones || []));
  }, [form.recipient_city]);

  // Load areas when zone changes
  useEffect(() => {
    if (!form.recipient_zone) { setAreas([]); return; }
    fetch(`/api/pathao/areas?zone_id=${form.recipient_zone}`)
      .then((r) => r.json())
      .then((d) => setAreas(d.areas || []));
  }, [form.recipient_zone]);

  const riskAnalysis = useMemo(() => {
    return analyzeCustomerRisk({
      fraud_data: order.fraud_data,
      fraud_status: order.fraud_status,
      fraud_score: order.fraud_score,
    });
  }, [order.fraud_data, order.fraud_status, order.fraud_score]);

  const isHighRisk = riskAnalysis.isHighRisk;
  const isMediumRisk = riskAnalysis.isMediumRisk;
  const isReliableCustomer = riskAnalysis.isSafe && (riskAnalysis.delivered >= 3 || riskAnalysis.total >= 3);
  const [confirmedRisk, setConfirmedRisk] = useState(false);

  const isRedispatch = Boolean(order.pathao_consignment_id || order.internal_status === "dispatched");
  const [forceOverride, setForceOverride] = useState(isRedispatch);
  const [conflictError, setConflictError] = useState<string | null>(null);

  const set = (field: string, value: string) =>
    setForm((f) => ({ ...f, [field]: value }));

  const handleDispatch = async (overrideForce?: boolean) => {
    if (isHighRisk && !confirmedRisk) {
      toast.error("Please confirm risk verification before dispatching this customer!");
      return;
    }
    if (!form.store_id) { toast.error("Please select a pickup store"); return; }
    if (!form.recipient_phone) { toast.error("Recipient phone is required"); return; }

    const useForce = overrideForce !== undefined ? overrideForce : forceOverride;
    setLoading(true);
    setConflictError(null);
    try {
      const res = await fetch("/api/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          order_id: order.id,
          store_id: parseInt(form.store_id),
          recipient_city: form.recipient_city ? parseInt(form.recipient_city) : undefined,
          recipient_zone: form.recipient_zone ? parseInt(form.recipient_zone) : undefined,
          recipient_area: form.recipient_area ? parseInt(form.recipient_area) : undefined,
          delivery_type: parseInt(form.delivery_type),
          item_type: parseInt(form.item_type),
          item_quantity: parseInt(form.item_quantity),
          item_weight: parseFloat(form.item_weight),
          amount_to_collect: parseFloat(form.amount_to_collect),
          force: useForce,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 || data.error?.includes("force=true") || data.error?.includes("already dispatched")) {
          setConflictError(data.error);
          setForceOverride(true);
          return;
        }
        throw new Error(data.error || "Dispatch failed");
      }

      recordStoreUsage(form.store_id, 1);

      toast.success(
        isRedispatch
          ? `Re-dispatched! New Consignment: ${data.consignment_id}`
          : `Dispatched! Consignment: ${data.consignment_id}`,
        {
          description: `Delivery fee: ৳${data.delivery_fee}`,
          duration: 5000,
        }
      );
      onSuccess();
    } catch (err: any) {
      toast.error(err.message || "Dispatch failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-0 sm:p-4">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal */}
      <div className="relative w-full sm:max-w-lg bg-zinc-900 border border-zinc-800 rounded-t-2xl sm:rounded-2xl
                     overflow-hidden shadow-2xl max-h-[95dvh] flex flex-col animate-slide-in">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-zinc-800">
          <div>
            <h2 className="text-base font-bold text-zinc-100">{isRedispatch ? "Re-dispatch Order" : "Dispatch Order"}</h2>
            <p className="text-xs text-zinc-500">{order.shopify_order_name} · {order.customer_name}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors">
            <X size={18} />
          </button>
        </div>

        {/* Re-dispatch info banner */}
        {isRedispatch && (
          <div className="px-4 py-2 bg-indigo-500/10 border-b border-indigo-500/20 flex items-center justify-between text-xs text-indigo-300">
            <div className="flex items-center gap-2">
              <RotateCw size={13} className="text-indigo-400 shrink-0" />
              <span>
                {order.pathao_consignment_id
                  ? <>Re-dispatching order (Active Consignment: <strong className="font-mono text-zinc-100">{order.pathao_consignment_id}</strong>)</>
                  : <>Re-dispatching order to Pathao Courier</>
                }
              </span>
            </div>
            <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300">
              Re-dispatch
            </span>
          </div>
        )}

        {/* Order summary */}
        <div className="px-4 py-3 bg-zinc-800/50 border-b border-zinc-800">
          <div className="flex gap-4 text-xs">
            <div>
              <p className="text-zinc-500">Items</p>
              <p className="text-zinc-200 font-medium mt-0.5">
                {lineItems.map((i: any) => `${i.title} ×${i.quantity}`).join(", ").slice(0, 60)}
              </p>
            </div>
            <div className="ml-auto text-right shrink-0">
              <p className="text-zinc-500">COD Amount</p>
              <p className="text-emerald-400 font-bold mt-0.5 text-base">৳{Number(order.total_price).toLocaleString()}</p>
            </div>
          </div>
        </div>

        {/* Risk & Reputation Banner */}
        {isHighRisk && (
          <div className="mx-4 mt-3 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-red-200">
              <AlertTriangle size={15} className="text-red-400 shrink-0" />
              High Return Risk Warning ({riskAnalysis.ratingLabel})
            </div>
            <p className="text-[11px] text-red-300/90 leading-relaxed">
              {riskAnalysis.recommendation}
            </p>
            <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={confirmedRisk}
                onChange={(e) => setConfirmedRisk(e.target.checked)}
                className="w-4 h-4 rounded border-red-500/40 text-red-600 focus:ring-red-500 bg-zinc-900"
              />
              <span className="text-[11px] font-medium text-red-200">
                I have verified this customer and accept the return risk
              </span>
            </label>
          </div>
        )}

        {isMediumRisk && (
          <div className="mx-4 mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-amber-200">
              <AlertTriangle size={15} className="text-amber-400 shrink-0" />
              Moderate Return Risk ({riskAnalysis.returnRatio}% return rate)
            </div>
            <p className="text-[11px] text-amber-300/90 leading-relaxed">
              {riskAnalysis.recommendation}
            </p>
          </div>
        )}

        {isReliableCustomer && (
          <div className="mx-4 mt-3 p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-300 flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
              <span className="text-[11px] font-medium text-emerald-200 truncate">
                {riskAnalysis.ratingLabel} · {riskAnalysis.successRatio}% Courier Success ({riskAnalysis.delivered} Delivered{riskAnalysis.returned > 0 ? `, ${riskAnalysis.returned} Ret` : ""})
              </span>
            </div>
            <span className="text-[10px] uppercase font-bold text-emerald-400 bg-emerald-500/20 px-2 py-0.5 rounded-full shrink-0">
              Safe
            </span>
          </div>
        )}

        {/* Form */}
        <div className="overflow-y-auto flex-1 p-4 space-y-4">
          {/* Pickup Store */}
          <Section icon={<MapPin size={14} />} title="Pickup Store">
            <Field label="Store *">
              <select value={form.store_id} onChange={(e) => set("store_id", e.target.value)} className={selectCls}>
                {stores.length === 0 && <option value="">Loading stores...</option>}
                {stores.map((s) => {
                  const defaultId = getMostFrequentStoreId(stores) || (storeId ? String(storeId) : "") || String(stores.find((st) => st.is_default_store)?.store_id || "");
                  const isDefault = String(s.store_id) === defaultId;
                  return (
                    <option key={s.store_id} value={s.store_id}>
                      {s.store_name} {isDefault ? "★ (Default)" : ""} {s.store_address ? `- ${s.store_address}` : ""}
                    </option>
                  );
                })}
              </select>
            </Field>
          </Section>

          {/* Recipient */}
          <Section icon={<Package size={14} />} title="Recipient Details">
            <InputRow>
              <Field label="Name">
                <input value={form.recipient_name} onChange={(e) => set("recipient_name", e.target.value)}
                  className={inputCls} placeholder="Recipient name" />
              </Field>
              <Field label="Phone *">
                <input value={form.recipient_phone} onChange={(e) => set("recipient_phone", e.target.value)}
                  className={inputCls} placeholder="01XXXXXXXXX" />
              </Field>
            </InputRow>
            <Field label="Address">
              <input value={form.recipient_address} onChange={(e) => set("recipient_address", e.target.value)}
                className={inputCls} placeholder="House, Road, Area" />
            </Field>
          </Section>



          {/* Parcel Details */}
          <Section icon={<Weight size={14} />} title="Parcel Details">
            <InputRow>
              <Field label="Weight (kg)">
                <input type="number" step="0.1" min="0.1" value={form.item_weight}
                  onChange={(e) => set("item_weight", e.target.value)} className={inputCls} />
              </Field>
              <Field label="Quantity">
                <input type="number" min="1" value={form.item_quantity}
                  onChange={(e) => set("item_quantity", e.target.value)} className={inputCls} />
              </Field>
            </InputRow>
            <InputRow>
              <Field label="Delivery Type">
                <select value={form.delivery_type} onChange={(e) => set("delivery_type", e.target.value)} className={selectCls}>
                  <option value="48">Normal (48h)</option>
                  <option value="12">On-Demand (Same day)</option>
                </select>
              </Field>
              <Field label="Item Type">
                <select value={form.item_type} onChange={(e) => set("item_type", e.target.value)} className={selectCls}>
                  <option value="2">Parcel</option>
                  <option value="1">Document</option>
                </select>
              </Field>
            </InputRow>
            <Field label="Description">
              <input value={form.item_description} onChange={(e) => set("item_description", e.target.value)}
                className={inputCls} placeholder="Item description" maxLength={100} />
            </Field>
          </Section>

          {/* Conflict Error with Force Re-dispatch Action */}
          {conflictError && (
            <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
              <div className="flex items-start gap-2 text-xs text-amber-300">
                <AlertTriangle size={15} className="shrink-0 text-amber-400 mt-0.5" />
                <div>
                  <p className="font-semibold text-amber-200">Consignment Notice</p>
                  <p className="text-amber-300/80 mt-0.5">{conflictError}</p>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleDispatch(true)}
                  className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-lg transition-colors flex items-center gap-1.5 shadow"
                >
                  <RotateCw size={13} />
                  Force Re-dispatch Now
                </button>
              </div>
            </div>
          )}

          {/* Payment */}
          <Section icon={<DollarSign size={14} />} title="Payment">
            <Field label="Amount to Collect (COD) ৳">
              <input type="number" value={form.amount_to_collect}
                onChange={(e) => set("amount_to_collect", e.target.value)}
                className={`${inputCls} text-emerald-400 font-bold`} />
            </Field>
            <Field label="Special Instruction">
              <input value={form.special_instruction} onChange={(e) => set("special_instruction", e.target.value)}
                className={inputCls} placeholder="e.g. Handle with care" />
            </Field>
          </Section>
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-zinc-800 bg-zinc-900">
          <button
            onClick={() => handleDispatch()}
            disabled={loading || (isHighRisk && !confirmedRisk)}
            className={`w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl font-bold text-sm transition-all
              ${
                isHighRisk && !confirmedRisk
                  ? "bg-zinc-800 text-zinc-500 cursor-not-allowed border border-zinc-700/50"
                  : "bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-600/25"
              }
              disabled:opacity-60 disabled:cursor-not-allowed`}
          >
            {loading ? (
              <>
                <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                {isRedispatch ? "Re-dispatching..." : "Dispatching..."}
              </>
            ) : isHighRisk && !confirmedRisk ? (
              <>
                <AlertTriangle size={16} className="text-red-400" />
                Confirm Risk Verification to {isRedispatch ? "Re-dispatch" : "Dispatch"}
              </>
            ) : (
              <>
                {isRedispatch ? <RotateCw size={16} /> : <Truck size={16} />}
                {isRedispatch ? "Re-dispatch to Pathao" : "Dispatch to Pathao"}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

// Helpers
const inputCls = "w-full px-3 py-2 bg-zinc-800 border border-zinc-700 rounded-lg text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500";
const selectCls = "w-full px-2.5 py-2 bg-zinc-800 border border-zinc-700 rounded-lg text-xs text-zinc-200 focus:outline-none focus:border-indigo-500";

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
        {icon}{title}
      </div>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function InputRow({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-2 gap-2">{children}</div>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs text-zinc-500 mb-1">{label}</label>
      {children}
    </div>
  );
}
