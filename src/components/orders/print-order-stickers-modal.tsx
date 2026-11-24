"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { toast } from "sonner";
import {
  X,
  Printer,
  Settings2,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Check,
  AlertCircle,
  Edit3,
} from "lucide-react";
import type { OrderStickerData, OrderStickerConfig } from "@/types/order-sticker";
import { DEFAULT_75X100_CONFIG } from "@/types/order-sticker";
import { OrderStickerThermalCard } from "./order-sticker-thermal-card";
import {
  loadOrderStickerConfig,
  saveOrderStickerConfig,
  resetOrderStickerConfig,
  setCustomDiscountReason,
} from "@/lib/order-sticker-config";
import {
  printOrderStickersViaIframe,
  printTestCalibrationSticker,
} from "@/lib/order-sticker-printer";

interface PrintOrderStickersModalProps {
  isOpen: boolean;
  onClose: () => void;
  orderIds: string[];
  initialStoreName?: string | null;
}

export function PrintOrderStickersModal({
  isOpen,
  onClose,
  orderIds,
  initialStoreName,
}: PrintOrderStickersModalProps) {
  const [config, setConfig] = useState<OrderStickerConfig>(DEFAULT_75X100_CONFIG);
  const [showSettings, setShowSettings] = useState(false);
  const [viewMode, setViewMode] = useState<"single" | "all">("single");

  // Data fetching and batch states
  const [stickers, setStickers] = useState<OrderStickerData[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const [isTestPrinting, setIsTestPrinting] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [storeName, setStoreName] = useState<string>(initialStoreName || "UNIVERSES");

  // Inline custom discount editing
  const [editingDiscountId, setEditingDiscountId] = useState<string | null>(null);
  const [discountReasonInput, setDiscountReasonInput] = useState("");

  // Load saved configuration on mount
  useEffect(() => {
    const saved = loadOrderStickerConfig();
    setConfig(saved);
  }, []);

  // Fetch stickers data
  const fetchStickers = useCallback(
    async (idsToFetch: string[], appendOrReplace: "replace" | "merge" = "replace") => {
      if (idsToFetch.length === 0) return;

      if (appendOrReplace === "replace") {
        setLoading(true);
      } else {
        setIsRetrying(true);
      }

      try {
        const savedConfig = loadOrderStickerConfig();
        const res = await fetch("/api/orders/stickers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderIds: idsToFetch,
            customDiscountReasons: savedConfig.customDiscountReasons || {},
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || "Failed to retrieve order details from Shopify");
        }

        if (data.storeName) {
          setStoreName(data.storeName);
        }

        const newStickers: OrderStickerData[] = data.stickers || [];

        if (appendOrReplace === "replace") {
          setStickers(newStickers);
          setCurrentIndex(0);
        } else {
          setStickers((prev) => {
            const map = new Map<string, OrderStickerData>();
            for (const s of prev) map.set(s.orderId, s);
            for (const s of newStickers) map.set(s.orderId, s);
            return idsToFetch.map((id) => map.get(id)).filter(Boolean) as OrderStickerData[];
          });
        }

        if (data.failedCount > 0) {
          toast.warning(`${data.failedCount} order(s) could not be verified from Shopify`);
        } else if (appendOrReplace === "merge") {
          toast.success("Successfully retried failed orders");
        }
      } catch (err: any) {
        console.error("[PrintOrderStickersModal] Error fetching stickers:", err);
        toast.error(err.message || "Failed to load order sticker data");
      } finally {
        setLoading(false);
        setIsRetrying(false);
      }
    },
    []
  );

  useEffect(() => {
    if (isOpen && orderIds.length > 0) {
      fetchStickers(orderIds, "replace");
    } else {
      setStickers([]);
      setCurrentIndex(0);
    }
  }, [isOpen, orderIds, fetchStickers]);

  const validStickers = useMemo(() => stickers.filter((s) => s.isValid), [stickers]);
  const failedCount = orderIds.length - validStickers.length;
  const currentSticker = stickers[currentIndex] || stickers[0] || null;

  // Handle retry for failed orders only
  const handleRetryFailed = () => {
    const validIds = new Set(validStickers.map((s) => s.orderId));
    const failedIds = orderIds.filter((id) => !validIds.has(id));
    if (failedIds.length === 0) return;
    fetchStickers(failedIds, "merge");
  };

  const updateConfig = (updates: Partial<OrderStickerConfig>) => {
    const updated: OrderStickerConfig = {
      ...config,
      ...updates,
    };
    setConfig(updated);
    saveOrderStickerConfig(updated);
  };

  // Save custom discount reason for current order
  const handleSaveCustomDiscountReason = (orderId: string) => {
    const updatedConfig = setCustomDiscountReason(orderId, discountReasonInput.trim());
    setConfig(updatedConfig);
    setStickers((prev) =>
      prev.map((s) => {
        if (s.orderId === orderId) {
          return {
            ...s,
            financials: {
              ...s.financials,
              discountReason: discountReasonInput.trim() || s.financials.discountReason,
            },
          };
        }
        return s;
      })
    );
    setEditingDiscountId(null);
    toast.success("Updated custom discount reason");
  };

  // Test Print Calibration
  const handleTestPrint = async () => {
    setIsTestPrinting(true);
    try {
      const ok = await printTestCalibrationSticker(config);
      if (ok) {
        toast.success("Submitted test calibration sticker to printer");
      }
    } catch (e: any) {
      toast.error(e.message || "Test print failed");
    } finally {
      setIsTestPrinting(false);
    }
  };

  // Print All Valid Stickers
  const handlePrintAll = async () => {
    if (validStickers.length === 0) {
      toast.error("No verified stickers ready to print");
      return;
    }
    setIsPrinting(true);
    try {
      const success = await printOrderStickersViaIframe(validStickers, config);
      if (success) {
        toast.success(`Sent ${validStickers.length} sticker(s) to printer`);
      }
    } catch (err: any) {
      toast.error(err.message || "Print submission failed");
    } finally {
      setIsPrinting(false);
    }
  };

  // Print Current Sticker Only
  const handlePrintCurrent = async () => {
    if (!currentSticker) return;
    setIsPrinting(true);
    try {
      const success = await printOrderStickersViaIframe([currentSticker], config);
      if (success) {
        toast.success(`Sent sticker ${currentSticker.orderNumber} to printer`);
      }
    } catch (err: any) {
      toast.error(err.message || "Print submission failed");
    } finally {
      setIsPrinting(false);
    }
  };

  // Dedicated Tab Fallback
  const handleOpenDedicatedTab = () => {
    const validIds = validStickers.map((s) => s.orderId).join(",");
    window.open(`/print/order-stickers?ids=${validIds}`, "_blank");
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/80 backdrop-blur-xs" onClick={onClose} />

      {/* Modal Dialog */}
      <div className="relative w-full max-w-4xl bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh] text-zinc-100 z-10">
        {/* Header */}
        <div className="flex items-center justify-between px-5 h-14 border-b border-zinc-800 bg-zinc-950 shrink-0">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold tracking-tight text-zinc-100">
              Print Stickers
            </h2>
            <span className="text-[11px] font-mono text-zinc-400 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded">
              {orderIds.length} {orderIds.length === 1 ? "order" : "orders"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setShowSettings(!showSettings)}
              className={`h-8 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 transition-colors ${
                showSettings
                  ? "bg-zinc-800 text-zinc-100 border-zinc-700"
                  : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
              }`}
              title="Printer settings"
            >
              <Settings2 size={14} />
              <span>Settings</span>
            </button>
            <button
              onClick={onClose}
              className="h-8 w-8 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900 flex items-center justify-center transition-colors"
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Status / Counters Bar */}
        <div className="px-5 h-10 bg-zinc-900/50 border-b border-zinc-800/80 flex items-center justify-between gap-3 shrink-0 text-xs">
          <div className="flex items-center gap-3 text-zinc-400">
            <span>
              Selected <strong className="text-zinc-200 font-mono font-medium">{orderIds.length}</strong>
            </span>
            <span className="text-zinc-700">·</span>
            <span className="flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              Ready <strong className="text-zinc-200 font-mono font-medium">{validStickers.length}</strong>
            </span>
            {failedCount > 0 && (
              <>
                <span className="text-zinc-700">·</span>
                <span className="flex items-center gap-1.5 text-rose-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                  Failed <strong className="font-mono font-medium">{failedCount}</strong>
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {failedCount > 0 && (
              <button
                onClick={handleRetryFailed}
                disabled={isRetrying || loading}
                className="h-7 flex items-center gap-1 px-2 rounded-md bg-rose-950/40 text-rose-300 border border-rose-500/30 hover:bg-rose-900/40 transition-colors disabled:opacity-50 text-[11px] font-medium"
              >
                <RefreshCw size={11} className={isRetrying ? "animate-spin" : ""} />
                Retry ({failedCount})
              </button>
            )}

            {/* View Mode Toggle */}
            <div className="flex items-center bg-zinc-900 border border-zinc-800 rounded-md p-0.5">
              <button
                onClick={() => setViewMode("single")}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  viewMode === "single"
                    ? "bg-zinc-800 text-zinc-100 shadow-xs"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Single
              </button>
              <button
                onClick={() => setViewMode("all")}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  viewMode === "all"
                    ? "bg-zinc-800 text-zinc-100 shadow-xs"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Grid ({validStickers.length})
              </button>
            </div>
          </div>
        </div>

        {/* Settings Drawer (Collapsible) */}
        {showSettings && (
          <div className="p-4 bg-zinc-900/90 border-b border-zinc-800 text-xs space-y-3.5 shrink-0">
            <div className="flex items-center justify-between pb-2 border-b border-zinc-800/80">
              <span className="font-medium text-zinc-200">Printer &amp; Label Configuration</span>
              <div className="flex items-center gap-3">
                <button
                  onClick={handleTestPrint}
                  disabled={isTestPrinting}
                  className="h-7 px-2.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 font-medium flex items-center gap-1.5 transition-colors text-[11px]"
                >
                  {isTestPrinting ? "Printing…" : "Test Print"}
                </button>
                <button
                  onClick={() => {
                    const reset = resetOrderStickerConfig();
                    setConfig(reset);
                    toast.success("Reset to default 75×100mm settings");
                  }}
                  className="text-zinc-400 hover:text-zinc-200 text-[11px] underline underline-offset-2"
                >
                  Reset Defaults
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
              {/* Preset Lock */}
              <div className="space-y-1">
                <label className="text-zinc-400 text-[11px]">Format</label>
                <div className="h-8 px-2.5 bg-zinc-950 border border-zinc-800 rounded-md text-zinc-300 font-mono text-[11px] flex items-center justify-between">
                  <span>75 × 100 mm</span>
                  <span className="text-zinc-500">203 DPI</span>
                </div>
              </div>

              {/* Store Name Header */}
              <div className="space-y-1">
                <label className="text-zinc-400 text-[11px]">Store Header</label>
                <input
                  type="text"
                  placeholder="UNIVERSES"
                  value={config.storeNameOverride || ""}
                  onChange={(e) => updateConfig({ storeNameOverride: e.target.value })}
                  className="w-full h-8 bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded-md px-2.5 text-zinc-200 text-xs outline-none placeholder-zinc-600"
                />
              </div>

              {/* Alignment Offsets */}
              <div className="space-y-1">
                <label className="text-zinc-400 text-[11px]">Offsets (mm)</label>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    step="0.5"
                    min="-10"
                    max="10"
                    placeholder="Top 0"
                    value={config.topOffsetMm || 0}
                    onChange={(e) => updateConfig({ topOffsetMm: parseFloat(e.target.value) || 0 })}
                    className="w-full h-8 bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded-md px-2 text-zinc-200 font-mono text-xs outline-none"
                    title="Top Offset (mm)"
                  />
                  <input
                    type="number"
                    step="0.5"
                    min="-10"
                    max="10"
                    placeholder="Left 0"
                    value={config.leftOffsetMm || 0}
                    onChange={(e) => updateConfig({ leftOffsetMm: parseFloat(e.target.value) || 0 })}
                    className="w-full h-8 bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded-md px-2 text-zinc-200 font-mono text-xs outline-none"
                    title="Left Offset (mm)"
                  />
                </div>
              </div>

              {/* Additional Delivery Instruction */}
              <div className="space-y-1">
                <label className="text-zinc-400 text-[11px]">Footer Notice</label>
                <input
                  type="text"
                  placeholder="রাইডারের সামনে চেক করে নিবেন"
                  value={config.additionalNote ?? "রাইডারের সামনে চেক করে নিবেন"}
                  onChange={(e) => updateConfig({ additionalNote: e.target.value })}
                  className="w-full h-8 bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded-md px-2.5 text-zinc-200 text-xs outline-none placeholder-zinc-600"
                />
              </div>

              {/* Toggles */}
              <div className="flex items-center gap-4 sm:col-span-2 pt-1">
                <label className="flex items-center gap-2 cursor-pointer text-zinc-300 text-xs select-none">
                  <input
                    type="checkbox"
                    checked={config.showSku}
                    onChange={(e) => updateConfig({ showSku: e.target.checked })}
                    className="rounded bg-zinc-950 border-zinc-800 text-zinc-200 focus:ring-0"
                  />
                  <span>Show SKU</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer text-zinc-300 text-xs select-none">
                  <input
                    type="checkbox"
                    checked={config.showAltPhone}
                    onChange={(e) => updateConfig({ showAltPhone: e.target.checked })}
                    className="rounded bg-zinc-950 border-zinc-800 text-zinc-200 focus:ring-0"
                  />
                  <span>Show Alt Phone</span>
                </label>
              </div>
            </div>
          </div>
        )}

        {/* Workbench Body Area */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 flex flex-col items-center justify-center min-h-[360px] bg-zinc-950">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-16 text-center space-y-3">
              <RefreshCw className="w-5 h-5 text-zinc-400 animate-spin" />
              <p className="text-xs text-zinc-400">Loading sticker data…</p>
            </div>
          ) : stickers.length === 0 ? (
            <div className="text-center py-16 space-y-2">
              <AlertCircle className="w-6 h-6 text-zinc-600 mx-auto" />
              <p className="text-xs text-zinc-400">No order stickers to display</p>
            </div>
          ) : viewMode === "single" && currentSticker ? (
            /* Single Sticker Preview */
            <div className="flex flex-col items-center w-full max-w-md space-y-4">
              <div className="relative p-5 bg-zinc-900/40 border border-zinc-800/80 rounded-xl flex flex-col items-center justify-center shadow-lg">
                {/* Physical Dimension Tag */}
                <div className="text-[10px] font-mono text-zinc-500 mb-2">
                  75 × 100 mm · Direct Thermal
                </div>

                <div className="shadow-2xl shadow-black/80 ring-1 ring-zinc-700/30 rounded">
                  <OrderStickerThermalCard sticker={currentSticker} config={config} />
                </div>

                {/* Adaptive Density Alert for Multi-Item Orders */}
                {currentSticker.items.length > 4 && (
                  <div className="mt-3 text-[11px] text-zinc-400 bg-zinc-900 border border-zinc-800 px-3 py-1.5 rounded-md flex items-center gap-1.5 w-full">
                    <span>{currentSticker.items.length} items · Compact density active</span>
                  </div>
                )}

                {/* Custom Discount Reason Editor */}
                {currentSticker.financials.productDiscount > 0 && (
                  <div className="mt-3 w-full border-t border-zinc-800/80 pt-2 text-xs flex items-center justify-between gap-2">
                    {editingDiscountId === currentSticker.orderId ? (
                      <div className="flex items-center gap-1.5 w-full">
                        <input
                          type="text"
                          value={discountReasonInput}
                          onChange={(e) => setDiscountReasonInput(e.target.value)}
                          placeholder="e.g. VIP Customer, Promo..."
                          className="h-7 bg-zinc-950 border border-zinc-700 rounded px-2 text-xs text-zinc-100 flex-1 outline-none"
                        />
                        <button
                          onClick={() => handleSaveCustomDiscountReason(currentSticker.orderId)}
                          className="h-7 px-2.5 bg-zinc-200 hover:bg-white text-zinc-950 rounded text-xs font-medium"
                        >
                          Save
                        </button>
                        <button
                          onClick={() => setEditingDiscountId(null)}
                          className="h-7 px-2 text-zinc-400 hover:text-zinc-200 rounded text-xs"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between w-full text-[11px] text-zinc-400">
                        <span className="truncate">
                          Discount:{" "}
                          <span className="text-zinc-200">
                            {currentSticker.financials.discountReason || "None"}
                          </span>
                        </span>
                        <button
                          onClick={() => {
                            setDiscountReasonInput(currentSticker.financials.discountReason || "");
                            setEditingDiscountId(currentSticker.orderId);
                          }}
                          className="text-zinc-400 hover:text-zinc-200 flex items-center gap-1 text-[11px] font-medium ml-2 shrink-0 transition-colors"
                        >
                          <Edit3 size={11} /> Edit
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Navigation Carousel */}
              {stickers.length > 1 && (
                <div className="flex items-center justify-between w-full px-1">
                  <button
                    onClick={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
                    disabled={currentIndex === 0}
                    className="h-8 px-2.5 rounded-md bg-zinc-900 border border-zinc-800 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 disabled:opacity-40 transition-colors flex items-center gap-1"
                  >
                    <ChevronLeft size={14} /> Previous
                  </button>

                  <span className="text-xs font-mono text-zinc-400">
                    {currentIndex + 1} of {stickers.length} · <strong className="text-zinc-200 font-semibold">{currentSticker.orderNumber}</strong>
                  </span>

                  <button
                    onClick={() => setCurrentIndex((prev) => Math.min(stickers.length - 1, prev + 1))}
                    disabled={currentIndex === stickers.length - 1}
                    className="h-8 px-2.5 rounded-md bg-zinc-900 border border-zinc-800 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 disabled:opacity-40 transition-colors flex items-center gap-1"
                  >
                    Next <ChevronRight size={14} />
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* All Stickers Grid View */
            <div className="w-full">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5 p-2 justify-items-center">
                {stickers.map((stk, idx) => (
                  <div
                    key={stk.orderId}
                    onClick={() => {
                      setCurrentIndex(idx);
                      setViewMode("single");
                    }}
                    className={`cursor-pointer p-2 rounded-lg border transition-colors ${
                      currentIndex === idx
                        ? "border-zinc-400 bg-zinc-900 shadow-md"
                        : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900/70"
                    }`}
                  >
                    <OrderStickerThermalCard sticker={stk} config={config} />
                    <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-400 px-0.5">
                      <span className="font-mono text-zinc-200 font-medium">{stk.orderNumber}</span>
                      <span className="text-emerald-400 text-[10px] flex items-center gap-1">
                        <Check size={10} /> Ready
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-5 h-14 border-t border-zinc-800 bg-zinc-950 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <button
              onClick={handleOpenDedicatedTab}
              className="flex items-center gap-1.5 text-zinc-400 hover:text-zinc-200 underline underline-offset-2 transition-colors text-xs"
              title="Open print document in a new tab"
            >
              <ExternalLink size={13} />
              Open print tab
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="h-8 px-3 rounded-md text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
            >
              Cancel
            </button>

            {stickers.length > 1 && currentSticker && (
              <button
                onClick={handlePrintCurrent}
                disabled={isPrinting || loading}
                className="h-8 px-3 rounded-md text-xs font-medium text-zinc-200 hover:text-white bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 transition-colors disabled:opacity-50 flex items-center gap-1.5"
              >
                <Printer size={13} />
                Print {currentSticker.orderNumber}
              </button>
            )}

            <button
              onClick={handlePrintAll}
              disabled={isPrinting || loading || validStickers.length === 0}
              className="h-8 px-4 rounded-md text-xs font-semibold text-zinc-950 bg-zinc-100 hover:bg-white active:bg-zinc-200 transition-colors shadow-xs flex items-center gap-1.5 disabled:opacity-40 disabled:pointer-events-none"
            >
              {isPrinting ? (
                <>
                  <RefreshCw size={13} className="animate-spin" />
                  Sending…
                </>
              ) : (
                <>
                  <Printer size={13} />
                  Print {validStickers.length > 0 ? `${validStickers.length} Sticker${validStickers.length === 1 ? "" : "s"}` : "Stickers"}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
