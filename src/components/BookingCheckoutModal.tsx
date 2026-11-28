import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Award,
  Bike,
  Car,
  CheckCircle2,
  Clock,
  Coins,
  CreditCard,
  Grid3X3,
  Info,
  Layers,
  Lock,
  ShieldCheck,
  Smartphone,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import {
  cancelBooking,
  createBookingHold,
  fetchAuthSession,
  fetchBookingAvailability,
  fetchBookingDetail,
  fetchLotSpaces,
  fetchPaymentConfig,
  payBooking,
  resendVerificationEmail,
} from '../api/client';
import type {
  AuthUser,
  BookingAvailabilityResponse,
  BookingRecord,
  LotSpacesMapResponse,
  ParkingSpaceSlot,
  PaymentConfigResponse,
  PaymentMethodType,
  PreferenceType,
  VehicleType,
} from '../types/parking';
import { runRazorpayCheckoutFlow } from '../utils/razorpayCheckout';
import type { SelectedLotContext } from './ParkingDetails';
import { ParkingSlotGrid } from './ParkingSlotGrid';
import { QrCodeDisplay } from './QrCodeDisplay';

interface BookingCheckoutModalProps {
  lot: SelectedLotContext;
  authUser: AuthUser | null;
  initialArrivalTime?: string | null;
  initialDurationMinutes?: number;
  initialVehicleType?: VehicleType;
  initialFloorId?: number | null;
  initialZoneId?: number | null;
  initialSpaceId?: number | null;
  initialSpaceCode?: string | null;
  initialPreference?: PreferenceType;
  onClose: () => void;
  onRequireAuth: () => void;
  onBookingConfirmed: (booking: BookingRecord) => void;
  onViewMyBookings: () => void;
  onUserLoyaltyRefresh?: () => void;
}

const DURATION_PRESETS = [60, 120, 180, 240, 480];

function formatLocalInput(dt: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function getDefaultArrivalInput(initialIso?: string | null): string {
  if (initialIso && initialIso.length >= 16) {
    const parsed = new Date(initialIso.length === 16 ? `${initialIso}:00` : initialIso);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now() - 5 * 60 * 1000) {
      return initialIso.slice(0, 16);
    }
  }
  const dt = new Date(Date.now() + 30 * 60 * 1000);
  const mins = dt.getMinutes();
  const rounded = Math.ceil(mins / 15) * 15;
  dt.setMinutes(rounded, 0, 0);
  return formatLocalInput(dt);
}

function addMinutesToLocalInput(startInput: string, minutes: number): string {
  const dt = new Date(`${startInput.slice(0, 16)}:00`);
  if (Number.isNaN(dt.getTime())) {
    return formatLocalInput(new Date(Date.now() + (30 + minutes) * 60 * 1000));
  }
  return formatLocalInput(new Date(dt.getTime() + minutes * 60 * 1000));
}

function formatCountdown(msRemaining: number): string {
  const totalSeconds = Math.max(0, Math.floor(msRemaining / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function BookingCheckoutModal({
  lot,
  authUser,
  initialArrivalTime,
  initialDurationMinutes = 120,
  initialVehicleType,
  initialFloorId = null,
  initialZoneId = null,
  initialSpaceId = null,
  initialSpaceCode = null,
  initialPreference = 'best_match',
  onClose,
  onRequireAuth,
  onBookingConfirmed,
  onViewMyBookings,
  onUserLoyaltyRefresh,
}: BookingCheckoutModalProps) {
  const defaultVehicle: VehicleType = useMemo(() => {
    if (lot.supported_vehicles === 'bike') return 'bike';
    if (lot.supported_vehicles === 'car') return 'car';
    return initialVehicleType === 'bike' ? 'bike' : 'car';
  }, [lot.supported_vehicles, initialVehicleType]);

  const [step, setStep] = useState<'configure' | 'select_slot' | 'review' | 'hold' | 'confirmed'>('configure');
  const [startTimeInput, setStartTimeInput] = useState<string>(() =>
    getDefaultArrivalInput(initialArrivalTime),
  );
  const [endTimeInput, setEndTimeInput] = useState<string>(() =>
    addMinutesToLocalInput(getDefaultArrivalInput(initialArrivalTime), initialDurationMinutes),
  );
  const [vehicleType, setVehicleType] = useState<VehicleType>(defaultVehicle);
  const [vehicleNumber, setVehicleNumber] = useState<string>('');
  const [spacesReserved, setSpacesReserved] = useState<number>(1);
  const [redeemPoints, setRedeemPoints] = useState<number>(0);
  const [selectedFloorId, setSelectedFloorId] = useState<number | null>(initialFloorId);
  const [selectedZoneId, setSelectedZoneId] = useState<number | null>(initialZoneId);
  const [scopeExplicitlyAll, setScopeExplicitlyAll] = useState<boolean>(false);
  const [selectedSpaceId, setSelectedSpaceId] = useState<number | null>(initialSpaceId);
  const [selectedSpaceCode, setSelectedSpaceCode] = useState<string | null>(initialSpaceCode);
  const [spacesMap, setSpacesMap] = useState<LotSpacesMapResponse | null>(null);
  const [spacesLoading, setSpacesLoading] = useState<boolean>(true);
  const [spacesRefreshNonce, setSpacesRefreshNonce] = useState<number>(0);
  const [preference, setPreference] = useState<PreferenceType>(initialPreference);

  const [availability, setAvailability] = useState<BookingAvailabilityResponse | null>(null);
  const [availLoading, setAvailLoading] = useState<boolean>(true);
  const [availError, setAvailError] = useState<string | null>(null);

  const [activeHold, setActiveHold] = useState<BookingRecord | null>(null);
  const [holdCountdownMs, setHoldCountdownMs] = useState<number>(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodType>('test_upi');
  const [paymentConfig, setPaymentConfig] = useState<PaymentConfigResponse | null>(null);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [paymentMessage, setPaymentMessage] = useState<string | null>(null);
  const [localVerifiedOverride, setLocalVerifiedOverride] = useState<boolean>(false);
  const [resendVerifyLoading, setResendVerifyLoading] = useState<boolean>(false);
  const [resendVerifyFeedback, setResendVerifyFeedback] = useState<string | null>(null);

  useEffect(() => {
    setRedeemPoints(0);
    setLocalVerifiedOverride(false);
    setResendVerifyFeedback(null);
  }, [authUser?.id]);

  useEffect(() => {
    let active = true;
    fetchPaymentConfig()
      .then((cfg) => {
        if (active) setPaymentConfig(cfg);
      })
      .catch(() => {
        if (active) setPaymentConfig(null);
      });
    return () => {
      active = false;
    };
  }, []);

  // Sync availability check whenever booking window / spaces / vehicle / loyalty changes
  useEffect(() => {
    if (step !== 'configure' && step !== 'select_slot' && step !== 'review') return;
    if (!startTimeInput || !endTimeInput) return;

    const startMs = new Date(`${startTimeInput}:00`).getTime();
    const endMs = new Date(`${endTimeInput}:00`).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      setAvailLoading(false);
      setAvailability(null);
      setAvailError('Departure time must be after arrival time.');
      return;
    }

    const effectiveRedeemPreview = authUser && redeemPoints >= 10 ? redeemPoints : 0;

    let active = true;
    setAvailLoading(true);
    setAvailError(null);
    const timer = setTimeout(() => {
      fetchBookingAvailability({
        lot_id: lot.id,
        start_time: `${startTimeInput}:00`,
        end_time: `${endTimeInput}:00`,
        vehicle_type: vehicleType,
        spaces: selectedSpaceId !== null ? 1 : spacesReserved,
        redeem_points: effectiveRedeemPreview,
        floor_id: selectedFloorId,
        zone_id: selectedZoneId,
        space_id: selectedSpaceId,
        preference,
      })
        .then((res) => {
          if (active) setAvailability(res);
        })
        .catch((err) => {
          if (active) {
            setAvailability(null);
            setAvailError(err instanceof Error ? err.message : 'Unable to check bookable capacity.');
          }
        })
        .finally(() => {
          if (active) setAvailLoading(false);
        });
    }, 180);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    lot.id,
    startTimeInput,
    endTimeInput,
    vehicleType,
    spacesReserved,
    step,
    redeemPoints,
    authUser?.id,
    selectedFloorId,
    selectedZoneId,
    selectedSpaceId,
    preference,
  ]);

  // Fetch numbered parking slot map if owner configured bays
  useEffect(() => {
    if ((step !== 'configure' && step !== 'select_slot' && step !== 'review') || !startTimeInput || !endTimeInput) return;
    const startMs = new Date(`${startTimeInput}:00`).getTime();
    const endMs = new Date(`${endTimeInput}:00`).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      setSpacesLoading(false);
      return;
    }

    let active = true;
    setSpacesLoading(true);
    const timer = setTimeout(() => {
      fetchLotSpaces(lot.id, {
        start_time: `${startTimeInput}:00`,
        end_time: `${endTimeInput}:00`,
        vehicle_type: vehicleType,
      })
        .then((res) => {
          if (!active) return;
          setSpacesMap(res);
          if (selectedSpaceId !== null) {
            const match = res.spaces.find((sp) => sp.id === selectedSpaceId);
            if (!match || match.slot_state !== 'available') {
              setSelectedSpaceId(null);
              setSelectedSpaceCode(null);
            }
          }
        })
        .catch(() => {
          if (active) setSpacesMap(null);
        })
        .finally(() => {
          if (active) setSpacesLoading(false);
        });
    }, 160);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [lot.id, startTimeInput, endTimeInput, vehicleType, step, spacesRefreshNonce]);

  // Auto-guide into recommended/first active floor when multi-level facility opens
  useEffect(() => {
    if (
      (step !== 'configure' && step !== 'select_slot') ||
      scopeExplicitlyAll ||
      selectedFloorId !== null ||
      selectedZoneId !== null ||
      selectedSpaceId !== null ||
      !availability?.has_floors_zones
    ) {
      return;
    }
    const floors = availability.floors ?? [];
    if (floors.length === 0) return;

    if (spacesMap?.has_numbered_spaces) {
      const recFloorId = availability.recommended_floor_id ?? null;
      if (recFloorId !== null && spacesMap.spaces.some((sp) => sp.floor_id === recFloorId)) {
        setSelectedFloorId(recFloorId);
        return;
      }
      for (const fl of floors) {
        if (spacesMap.spaces.some((sp) => sp.floor_id === fl.id)) {
          setSelectedFloorId(fl.id);
          return;
        }
      }
      return;
    }

    const recZoneId = availability.recommended_zone_id ?? null;
    const recFloorId = availability.recommended_floor_id ?? null;
    if (recFloorId !== null && recZoneId !== null) {
      setSelectedFloorId(recFloorId);
      setSelectedZoneId(recZoneId);
      return;
    }
    for (const fl of floors) {
      const z = fl.zones.find((zn) => zn.is_eligible) ?? fl.zones[0];
      if (z) {
        setSelectedFloorId(fl.id);
        setSelectedZoneId(z.id);
        return;
      }
    }
  }, [
    step,
    scopeExplicitlyAll,
    selectedFloorId,
    selectedZoneId,
    selectedSpaceId,
    spacesMap,
    availability?.has_floors_zones,
    availability?.floors,
    availability?.recommended_floor_id,
    availability?.recommended_zone_id,
  ]);

  // Countdown tick for temporary hold
  useEffect(() => {
    if (step !== 'hold' || !activeHold?.hold_expires_at || activeHold.status !== 'held') {
      return;
    }

    const updateTick = () => {
      const expiresMs = new Date(activeHold.hold_expires_at!).getTime();
      const remaining = Math.max(0, expiresMs - Date.now());
      setHoldCountdownMs(remaining);
      if (remaining === 0) {
        fetchBookingDetail(activeHold.id)
          .then((fresh) => {
            setActiveHold(fresh);
          })
          .catch(() => {
            // Keep existing state if fetch fails
          });
      }
    };

    updateTick();
    const interval = setInterval(updateTick, 1000);
    return () => clearInterval(interval);
  }, [step, activeHold?.id, activeHold?.hold_expires_at, activeHold?.status]);

  function applyDurationPreset(mins: number) {
    setEndTimeInput(addMinutesToLocalInput(startTimeInput, mins));
  }

  const isEmailUnverified = Boolean(
    authUser && authUser.email_verified === false && !localVerifiedOverride,
  );

  async function handleModalResendVerification() {
    setResendVerifyLoading(true);
    setResendVerifyFeedback(null);
    try {
      const res = await resendVerificationEmail();
      setResendVerifyFeedback(
        res.sent
          ? res.message || 'Verification email sent. Check your inbox.'
          : res.error || res.message || 'Unable to send verification email.',
      );
    } catch (err) {
      setResendVerifyFeedback(
        err instanceof Error ? err.message : 'Unable to send verification email.',
      );
    } finally {
      setResendVerifyLoading(false);
    }
  }

  async function handleModalRefreshVerification() {
    try {
      const session = await fetchAuthSession();
      if (session.authenticated && session.user?.email_verified) {
        setLocalVerifiedOverride(true);
        setResendVerifyFeedback('Email verified! You can now hold and reserve parking.');
      } else {
        setResendVerifyFeedback('Your email is still pending verification.');
      }
      onUserLoyaltyRefresh?.();
    } catch {
      setResendVerifyFeedback('Could not refresh verification status right now.');
    }
  }

  async function handleCreateHold() {
    if (!authUser) {
      onRequireAuth();
      return;
    }
    setActionLoading(true);
    setActionError(null);
    setPaymentMessage(null);
    try {
      const hold = await createBookingHold({
        lot_id: lot.id,
        floor_id: selectedFloorId,
        zone_id: selectedZoneId,
        space_id: selectedSpaceId,
        preference,
        start_time: `${startTimeInput}:00`,
        end_time: `${endTimeInput}:00`,
        vehicle_type: vehicleType,
        vehicle_number: vehicleNumber.trim() ? vehicleNumber.trim().toUpperCase() : null,
        spaces_reserved: selectedSpaceId !== null ? 1 : spacesReserved,
        redeem_points: redeemPoints >= 10 ? redeemPoints : 0,
      });
      setActiveHold(hold);
      setStep('hold');
      onUserLoyaltyRefresh?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to reserve temporary capacity hold.');
      setSpacesRefreshNonce((n) => n + 1);
    } finally {
      setActionLoading(false);
    }
  }

  async function handlePayment(outcome: 'success' | 'fail') {
    if (!activeHold) return;
    setActionLoading(true);
    setActionError(null);
    setPaymentMessage(null);
    try {
      const updated = await payBooking(activeHold.id, {
        payment_method: paymentMethod,
        simulate_outcome: outcome,
      });
      setActiveHold(updated);
      if (updated.status === 'confirmed') {
        setStep('confirmed');
        onBookingConfirmed(updated);
      } else {
        setSpacesRefreshNonce((n) => n + 1);
        setPaymentMessage(
          'Simulated payment failed (Test Mode). Your temporary capacity hold was released and any redeemed points were restored.',
        );
      }
      onUserLoyaltyRefresh?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Payment simulation failed.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleRazorpayCheckout() {
    if (!activeHold) return;
    setActionLoading(true);
    setActionError(null);
    setPaymentMessage(null);
    try {
      const result = await runRazorpayCheckoutFlow(activeHold.id);
      if (result.status === 'confirmed') {
        setActiveHold(result.booking);
        setStep('confirmed');
        onBookingConfirmed(result.booking);
        onUserLoyaltyRefresh?.();
      } else if (result.status === 'failed') {
        if (result.booking) {
          setActiveHold(result.booking);
        }
        setSpacesRefreshNonce((n) => n + 1);
        setActionError(`${result.message} Your 10-minute hold remains active so you can retry.`);
      } else {
        setPaymentMessage('Razorpay checkout closed. Your temporary hold remains active until the timer expires.');
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to launch Razorpay Test Mode checkout.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleCancelHold() {
    if (!activeHold) return;
    setActionLoading(true);
    setActionError(null);
    try {
      const updated = await cancelBooking(activeHold.id, 'Cancelled during checkout');
      setActiveHold(updated);
      setPaymentMessage('Temporary hold cancelled, capacity released, and any redeemed points restored.');
      onUserLoyaltyRefresh?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to cancel hold.');
    } finally {
      setActionLoading(false);
    }
  }

  const maxRedeemablePts = useMemo(() => {
    if (!authUser || !availability) return 0;
    const balance = authUser.reward_points_balance ?? 0;
    if (balance < 10) return 0;
    const afterTier = Math.max(
      0,
      availability.pricing.base_parking_amount_inr - availability.pricing.membership_discount_inr,
    );
    const maxByCharge = Math.floor((afterTier + 1e-9) / 0.1);
    return Math.max(0, Math.min(balance, maxByCharge));
  }, [authUser, availability]);

  const slotSelectionRequired = useMemo(() => {
    if (availability?.requires_space_selection) return true;
    if (!spacesMap?.has_numbered_spaces) return false;
    if (selectedZoneId !== null) {
      return spacesMap.spaces.some((sp) => sp.zone_id === selectedZoneId);
    }
    if (selectedFloorId !== null) {
      return spacesMap.spaces.some((sp) => sp.floor_id === selectedFloorId);
    }
    return spacesMap.spaces.length > 0;
  }, [availability?.requires_space_selection, spacesMap, selectedFloorId, selectedZoneId]);

  const selectedSlotDetail = useMemo(() => {
    if (selectedSpaceId === null || !spacesMap) return null;
    return spacesMap.spaces.find((sp) => sp.id === selectedSpaceId) ?? null;
  }, [selectedSpaceId, spacesMap]);

  const invalidPartialPoints = redeemPoints > 0 && redeemPoints < 10;
  const isHoldStillValid = activeHold?.status === 'held' && holdCountdownMs > 0;

  const hasNumberedSlotFlow = Boolean(spacesMap?.has_numbered_spaces && spacesMap.spaces.length > 0);
  const totalSteps = hasNumberedSlotFlow ? 5 : 4;
  const stepTitleLabel = hasNumberedSlotFlow
    ? step === 'configure'
      ? `Step 1 of ${totalSteps}: Date, Time & Vehicle`
      : step === 'select_slot'
        ? `Step 2 of ${totalSteps}: Select Floor & Parking Slot`
        : step === 'review'
          ? `Step 3 of ${totalSteps}: Review Booking Details`
          : step === 'hold'
            ? `Step 4 of ${totalSteps}: 10-Min Hold & Payment`
            : `Step 5 of ${totalSteps}: Confirmed QR Pass`
    : step === 'configure'
      ? 'Step 1 of 4: Window & Capacity'
      : step === 'review'
        ? 'Step 2 of 4: Review Booking Details'
        : step === 'hold'
          ? 'Step 3 of 4: 10-Min Hold & Payment'
          : 'Step 4 of 4: Confirmed QR Pass';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#101828]/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="booking-modal-title"
    >
      <div
        className={`max-h-[92vh] w-full overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-2xl transition-all ${
          step === 'select_slot' ? 'max-w-3xl' : 'max-w-2xl'
        }`}
      >
        {/* Modal Header */}
        <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-slate-200 bg-white px-6 py-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-[#008C99]">
              <span>Reserve Parking</span>
              <span aria-hidden="true">·</span>
              <span>{stepTitleLabel}</span>
            </div>
            <h2 id="booking-modal-title" className="mt-1 text-lg font-bold text-[#101828]">
              {lot.name}
            </h2>
            <p className="text-xs text-slate-500">
              {lot.area} · {lot.address}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close booking dialog"
            className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-[#F5F7FA] hover:text-[#101828]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6">
          {step === 'configure' && (
            <div className="space-y-5">
              {/* Honest Inventory Separation Notice */}
              <div className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-[#F5F7FA] px-4 py-3 text-xs text-slate-600">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#008C99]" />
                <span>
                  <strong className="font-semibold text-[#101828]">
                    {slotSelectionRequired
                      ? selectedSpaceId !== null
                        ? `Individual Bay Reservation (${selectedSpaceCode || `Space #${selectedSpaceId}`}):`
                        : 'Individual Numbered Bay Selection:'
                      : availability?.has_floors_zones
                        ? 'Floor & Zone Capacity Reservation:'
                        : 'General Capacity Reservation:'}
                  </strong>{' '}
                  Availability below uses confirmed bookable inventory minus overlapping holds and confirmed bookings—never AI-predicted forecasts.
                </span>
              </div>

              {/* 1. Arrival & Departure Time Window */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="book-start" className="block text-xs font-semibold text-slate-700">
                    Arrival Date &amp; Time
                  </label>
                  <input
                    id="book-start"
                    type="datetime-local"
                    value={startTimeInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      setStartTimeInput(val);
                      const curStart = new Date(`${startTimeInput}:00`).getTime();
                      const curEnd = new Date(`${endTimeInput}:00`).getTime();
                      const prevDur = curEnd > curStart ? Math.round((curEnd - curStart) / 60000) : 120;
                      setEndTimeInput(addMinutesToLocalInput(val, Math.max(30, prevDur)));
                    }}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-[#F5F7FA] px-3 py-2 font-mono text-xs font-medium text-[#101828] focus:border-[#00B8C8] focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="book-end" className="block text-xs font-semibold text-slate-700">
                    Departure Date &amp; Time
                  </label>
                  <input
                    id="book-end"
                    type="datetime-local"
                    value={endTimeInput}
                    onChange={(e) => {
                      if (e.target.value) setEndTimeInput(e.target.value);
                    }}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-[#F5F7FA] px-3 py-2 font-mono text-xs font-medium text-[#101828] focus:border-[#00B8C8] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              {/* Quick Duration Presets */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-500">Quick duration:</span>
                {DURATION_PRESETS.map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => applyDurationPreset(mins)}
                    className="rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs font-semibold text-[#101828] hover:border-[#00B8C8] hover:bg-[#F5F7FA]"
                  >
                    {mins / 60} hr{mins > 60 ? 's' : ''}
                  </button>
                ))}
              </div>

              {/* Vehicle Type, Spaces, Plate */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <span className="block text-xs font-semibold text-slate-700">Vehicle Type</span>
                  <div className="mt-1.5 grid grid-cols-2 gap-2">
                    {(['car', 'bike'] as const).map((vt) => {
                      const supported =
                        lot.supported_vehicles === 'both' || lot.supported_vehicles === vt;
                      return (
                        <button
                          key={vt}
                          type="button"
                          disabled={!supported}
                          onClick={() => setVehicleType(vt)}
                          className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold capitalize transition-colors ${
                            vehicleType === vt
                              ? 'border-[#101828] bg-[#101828] text-white'
                              : 'border-slate-200 bg-[#F5F7FA] text-slate-700 hover:bg-white'
                          } disabled:cursor-not-allowed disabled:opacity-40`}
                        >
                          {vt === 'car' ? <Car className="h-3.5 w-3.5" /> : <Bike className="h-3.5 w-3.5" />}
                          {vt}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label htmlFor="book-spaces" className="block text-xs font-semibold text-slate-700">
                    Spaces Required
                  </label>
                  <input
                    id="book-spaces"
                    type="number"
                    min={1}
                    max={slotSelectionRequired || selectedSpaceId !== null ? 1 : 20}
                    disabled={slotSelectionRequired || selectedSpaceId !== null}
                    value={slotSelectionRequired || selectedSpaceId !== null ? 1 : spacesReserved}
                    onChange={(e) => {
                      const n = Math.max(1, Math.min(20, Number(e.target.value) || 1));
                      setSpacesReserved(n);
                    }}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-[#F5F7FA] px-3 py-2 font-mono text-xs font-semibold text-[#101828] focus:border-[#00B8C8] focus:bg-white focus:outline-none disabled:opacity-60"
                  />
                  {slotSelectionRequired && (
                    <span className="mt-1 block text-[10px] text-slate-500">
                      1 individual bay per booking
                    </span>
                  )}
                </div>

                <div>
                  <label htmlFor="book-plate" className="block text-xs font-semibold text-slate-700">
                    Vehicle No. (Optional)
                  </label>
                  <input
                    id="book-plate"
                    type="text"
                    maxLength={24}
                    value={vehicleNumber}
                    onChange={(e) => setVehicleNumber(e.target.value.toUpperCase())}
                    placeholder="e.g. UP16AB1234"
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-[#F5F7FA] px-3 py-2 font-mono text-xs uppercase text-[#101828] placeholder:normal-case placeholder:text-slate-400 focus:border-[#00B8C8] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              {/* 2. Live Time-Window Capacity Summary (+ Zone picker only when no numbered slots exist) */}
              <div className="rounded-xl border border-slate-200 bg-[#F5F7FA] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#101828]">
                    Confirmed Window Inventory
                  </span>
                  {availability && (
                    <span className="font-mono text-xs text-slate-500 tabular-nums">
                      Owner Bookable Pool: {availability.bookable_capacity} spaces
                    </span>
                  )}
                </div>

                {availLoading ? (
                  <div className="mt-3 h-14 animate-pulse rounded-lg bg-slate-200/70" />
                ) : availError ? (
                  <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{availError}</span>
                  </div>
                ) : availability ? (
                  <div className="mt-3 space-y-3">
                    <div className="grid grid-cols-3 gap-3 text-center sm:text-left">
                      <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                        <span className="block text-[11px] text-slate-500">
                          {hasNumberedSlotFlow ? 'Open Bays' : 'Available Now'}
                        </span>
                        <span
                          className={`font-mono text-lg font-bold tabular-nums ${
                            availability.is_bookable ? 'text-[#16A34A]' : 'text-[#DC2626]'
                          }`}
                        >
                          {hasNumberedSlotFlow && spacesMap
                            ? spacesMap.available_count
                            : availability.available_bookable_spaces}
                        </span>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                        <span className="block text-[11px] text-slate-500">
                          {hasNumberedSlotFlow ? 'Floors' : 'Peak Overlapping'}
                        </span>
                        <span className="font-mono text-lg font-bold tabular-nums text-[#101828]">
                          {hasNumberedSlotFlow && (availability.floors ?? []).length > 0
                            ? (availability.floors ?? []).length
                            : availability.max_overlapping_reserved}
                        </span>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                        <span className="block text-[11px] text-slate-500">Duration</span>
                        <span className="font-mono text-lg font-bold tabular-nums text-[#101828]">
                          {(availability.duration_minutes / 60).toFixed(1)} hr
                        </span>
                      </div>
                    </div>

                    {hasNumberedSlotFlow && spacesMap && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-cyan-200 bg-cyan-50/70 px-3.5 py-2.5 text-xs text-[#101828]">
                        <div className="flex items-center gap-2">
                          <Grid3X3 className="h-4 w-4 shrink-0 text-[#008C99]" />
                          <span>
                            <strong>BookMyShow-Style Bay Layout Ready:</strong> Pick your parking floor and exact numbered bay (
                            {spacesMap.available_count} of {spacesMap.total_spaces} open) in the next step.
                          </span>
                        </div>
                        {selectedSpaceCode && (
                          <span className="rounded border border-blue-300 bg-blue-600 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                            Bay {selectedSpaceCode}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Zone capacity picker stays in Step 1 ONLY for zone-only facilities without numbered bays */}
                    {!hasNumberedSlotFlow && availability.has_floors_zones && (
                      <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 font-semibold text-[#101828]">
                            <Layers className="h-3.5 w-3.5 text-[#008C99]" />
                            <span>Select Floor &amp; Parking Zone</span>
                          </div>
                          <select
                            aria-label="Zone priority preference"
                            value={preference}
                            onChange={(e) => setPreference(e.target.value as PreferenceType)}
                            className="rounded border border-slate-200 bg-[#F5F7FA] px-2 py-1 text-[11px] font-semibold text-[#101828]"
                          >
                            <option value="best_match">Priority: Best Match</option>
                            <option value="nearest">Priority: Nearest Entrance</option>
                            <option value="cheapest">Priority: Cheapest Rate</option>
                            <option value="best_availability">Priority: Most Available</option>
                          </select>
                        </div>

                        {(availability.floors ?? []).length > 0 && (
                          <div className="mt-3 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] font-semibold text-slate-500">Floor:</span>
                            <button
                              type="button"
                              onClick={() => {
                                setScopeExplicitlyAll(true);
                                setSelectedFloorId(null);
                                setSelectedZoneId(null);
                              }}
                              className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                                selectedFloorId === null
                                  ? 'border-[#101828] bg-[#101828] text-white'
                                  : 'border-slate-200 bg-[#F5F7FA] text-slate-700 hover:bg-white'
                              }`}
                            >
                              All Floors
                            </button>
                            {(availability.floors ?? []).map((fl) => {
                              const flActive = selectedFloorId === fl.id;
                              return (
                                <button
                                  key={fl.id}
                                  type="button"
                                  onClick={() => {
                                    setScopeExplicitlyAll(false);
                                    setSelectedFloorId(fl.id);
                                    const matchingZone = fl.zones.find((z) => z.id === selectedZoneId);
                                    if (!matchingZone) {
                                      const bestZone =
                                        fl.zones.find((z) => z.is_recommended && z.is_eligible) ??
                                        fl.zones.find((z) => z.is_eligible) ??
                                        fl.zones[0] ??
                                        null;
                                      setSelectedZoneId(bestZone ? bestZone.id : null);
                                    }
                                  }}
                                  className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                                    flActive
                                      ? 'border-[#101828] bg-[#101828] text-white'
                                      : 'border-slate-200 bg-[#F5F7FA] text-slate-700 hover:bg-white'
                                  }`}
                                >
                                  {fl.name} ({fl.available_bookable_spaces} free)
                                </button>
                              );
                            })}
                          </div>
                        )}

                        <div className="mt-2.5 space-y-2">
                          <button
                            type="button"
                            onClick={() => {
                              setScopeExplicitlyAll(true);
                              setSelectedFloorId(null);
                              setSelectedZoneId(null);
                            }}
                            className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left transition-colors ${
                              selectedZoneId === null
                                ? 'border-[#00B8C8] bg-[#00D4E5]/10 text-[#101828]'
                                : 'border-slate-200 bg-[#F5F7FA] text-slate-700 hover:bg-white'
                            }`}
                          >
                            <div>
                              <span className="font-semibold">Smart Auto-Assign Best Zone</span>
                              {selectedZoneId === null &&
                                availability.selected_floor_name &&
                                availability.selected_zone_name && (
                                  <span className="block text-[11px] text-[#008C99]">
                                    Assigned: {availability.selected_floor_name} · {availability.selected_zone_name}
                                  </span>
                                )}
                            </div>
                            <span className="font-mono text-[11px] font-semibold">Auto</span>
                          </button>

                          {(availability.floors ?? [])
                            .filter((fl) => selectedFloorId === null || fl.id === selectedFloorId)
                            .map((fl) => (
                              <div key={fl.id} className="space-y-1">
                                <p className="pt-1 text-[11px] font-semibold text-slate-500">
                                  {fl.name} ({fl.available_bookable_spaces} bookable)
                                </p>
                                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                  {fl.zones.map((zn) => {
                                    const isPicked = selectedZoneId === zn.id;
                                    return (
                                      <button
                                        key={zn.id}
                                        type="button"
                                        disabled={!zn.is_eligible}
                                        onClick={() => {
                                          setScopeExplicitlyAll(false);
                                          setSelectedFloorId(fl.id);
                                          setSelectedZoneId(zn.id);
                                        }}
                                        className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                                          isPicked
                                            ? 'border-[#101828] bg-[#101828] text-white'
                                            : 'border-slate-200 bg-white text-[#101828] hover:border-[#00B8C8]'
                                        } disabled:cursor-not-allowed disabled:opacity-45`}
                                      >
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="font-semibold">
                                            {zn.name}
                                            {zn.is_recommended ? ' · Best' : ''}
                                          </span>
                                          <span className="font-mono text-[11px] font-semibold tabular-nums">
                                            ₹{zn.effective_price_per_hour}/hr
                                          </span>
                                        </div>
                                        <p
                                          className={`mt-0.5 text-[11px] tabular-nums ${
                                            isPicked ? 'text-slate-300' : 'text-slate-500'
                                          }`}
                                        >
                                          {zn.available_bookable_spaces}/{zn.bookable_capacity} free
                                          {zn.walking_distance_m !== null ? ` · ${zn.walking_distance_m}m` : ''}
                                        </p>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {!availability.is_bookable && availability.unavailable_reason && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                        <span>{availability.unavailable_reason}</span>
                      </div>
                    )}

                    {/* Quick Total Preview */}
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs">
                      <span className="text-slate-600">
                        Estimated Total ({(availability.duration_minutes / 60).toFixed(1)} hrs · ₹
                        {availability.pricing.price_per_hour}/hr + convenience fee)
                      </span>
                      <span className="font-mono text-sm font-bold text-[#008C99] tabular-nums">
                        ₹{availability.pricing.total_amount_inr.toFixed(2)}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              {actionError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs font-semibold text-[#101828] hover:bg-[#F5F7FA]"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  disabled={
                    availLoading ||
                    spacesLoading ||
                    !availability?.is_bookable
                  }
                  onClick={() => {
                    setActionError(null);
                    if (hasNumberedSlotFlow) {
                      setStep('select_slot');
                    } else {
                      setStep('review');
                    }
                  }}
                  className="inline-flex items-center gap-2 rounded-lg bg-[#101828] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D2939] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {hasNumberedSlotFlow ? (
                    <>
                      <Grid3X3 className="h-3.5 w-3.5 text-[#00D4E5]" />
                      Next: Select Floor &amp; Slot
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-[#00D4E5]" />
                      Review Booking Details
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {step === 'select_slot' && spacesMap?.has_numbered_spaces && (
            <div className="space-y-4">
              {/* Context summary strip for selected date/time/vehicle */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-[#F5F7FA] px-4 py-3 text-xs">
                <div className="flex flex-wrap items-center gap-3 text-[#101828]">
                  <span className="font-mono font-semibold">
                    {new Date(`${startTimeInput}:00`).toLocaleString([], {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}{' '}
                    →{' '}
                    {new Date(`${endTimeInput}:00`).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                  <span className="text-slate-400">·</span>
                  <span className="font-semibold capitalize">{vehicleType}</span>
                  {vehicleNumber.trim() && (
                    <>
                      <span className="text-slate-400">·</span>
                      <span className="font-mono">{vehicleNumber.trim().toUpperCase()}</span>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setStep('configure')}
                  className="font-semibold text-[#008C99] hover:text-[#101828]"
                >
                  Change Time / Vehicle
                </button>
              </div>

              {/* Floor Selector Bar & Zone Filter */}
              <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-[#101828]">
                    <Layers className="h-4 w-4 text-[#008C99]" />
                    <span>1. Choose Parking Floor &amp; Zone</span>
                  </div>
                  {availability?.has_floors_zones && (
                    <select
                      aria-label="Zone priority preference"
                      value={preference}
                      onChange={(e) => setPreference(e.target.value as PreferenceType)}
                      className="rounded border border-slate-200 bg-[#F5F7FA] px-2 py-1 text-[11px] font-semibold text-[#101828]"
                    >
                      <option value="best_match">Priority: Best Match</option>
                      <option value="nearest">Priority: Nearest Entrance</option>
                      <option value="cheapest">Priority: Cheapest Rate</option>
                      <option value="best_availability">Priority: Most Available</option>
                    </select>
                  )}
                </div>

                {/* Floor Selector Tabs */}
                {(availability?.floors ?? []).length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setScopeExplicitlyAll(true);
                        setSelectedFloorId(null);
                        setSelectedZoneId(null);
                      }}
                      className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                        selectedFloorId === null
                          ? 'border-[#101828] bg-[#101828] text-white'
                          : 'border-slate-200 bg-[#F5F7FA] text-[#101828] hover:border-[#00B8C8] hover:bg-white'
                      }`}
                    >
                      All Floors ({spacesMap.available_count}/{spacesMap.total_spaces} open)
                    </button>
                    {(availability?.floors ?? []).map((fl) => {
                      const flSpaces = spacesMap.spaces.filter((sp) => sp.floor_id === fl.id);
                      const flOpen = flSpaces.filter((sp) => sp.slot_state === 'available').length;
                      const flActive = selectedFloorId === fl.id;
                      return (
                        <button
                          key={fl.id}
                          type="button"
                          onClick={() => {
                            setScopeExplicitlyAll(false);
                            setSelectedFloorId(fl.id);
                            setSelectedZoneId(null);
                            if (selectedSpaceId !== null) {
                              const curSlot = spacesMap.spaces.find((sp) => sp.id === selectedSpaceId);
                              if (!curSlot || curSlot.floor_id !== fl.id) {
                                setSelectedSpaceId(null);
                                setSelectedSpaceCode(null);
                              }
                            }
                          }}
                          className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                            flActive
                              ? 'border-[#101828] bg-[#101828] text-white'
                              : 'border-slate-200 bg-[#F5F7FA] text-[#101828] hover:border-[#00B8C8] hover:bg-white'
                          }`}
                        >
                          {fl.name} ({flOpen}/{flSpaces.length} open)
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Zone Filter Pills on Selected Floor */}
                {(availability?.floors ?? []).length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                    <span className="text-[11px] font-semibold text-slate-500">Zone Filter:</span>
                    <button
                      type="button"
                      onClick={() => setSelectedZoneId(null)}
                      className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                        selectedZoneId === null
                          ? 'border-[#008C99] bg-cyan-50 text-[#007A87]'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-[#00B8C8]'
                      }`}
                    >
                      All Zones on Floor
                    </button>
                    {(availability?.floors ?? [])
                      .filter((fl) => selectedFloorId === null || fl.id === selectedFloorId)
                      .flatMap((fl) => fl.zones)
                      .map((zn) => {
                        const isPicked = selectedZoneId === zn.id;
                        const znSlots = spacesMap.spaces.filter((sp) => sp.zone_id === zn.id);
                        const znOpen = znSlots.filter((sp) => sp.slot_state === 'available').length;
                        return (
                          <button
                            key={zn.id}
                            type="button"
                            onClick={() => {
                              setScopeExplicitlyAll(false);
                              setSelectedFloorId(zn.floor_id);
                              setSelectedZoneId(isPicked ? null : zn.id);
                              if (!isPicked && selectedSpaceId !== null) {
                                const curSlot = spacesMap.spaces.find((sp) => sp.id === selectedSpaceId);
                                if (!curSlot || curSlot.zone_id !== zn.id) {
                                  setSelectedSpaceId(null);
                                  setSelectedSpaceCode(null);
                                }
                              }
                            }}
                            className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                              isPicked
                                ? 'border-[#008C99] bg-cyan-50 text-[#007A87]'
                                : 'border-slate-200 bg-white text-slate-700 hover:border-[#00B8C8]'
                            }`}
                          >
                            {zn.name} · ₹{zn.effective_price_per_hour}/hr ({znOpen}/{znSlots.length} open)
                          </button>
                        );
                      })}
                  </div>
                )}
              </div>

              {/* BookMyShow-style Interactive Parking Slot Map */}
              <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-[#101828]">
                    <Grid3X3 className="h-4 w-4 text-[#008C99]" />
                    <span>
                      2. Pick Your Numbered Parking Slot{' '}
                      {selectedSpaceCode ? `(Selected: ${selectedSpaceCode})` : '· Required'}
                    </span>
                  </div>
                  {selectedSpaceId !== null && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSpaceId(null);
                        setSelectedSpaceCode(null);
                      }}
                      className="rounded border border-slate-200 bg-[#F5F7FA] px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-white"
                    >
                      Deselect {selectedSpaceCode}
                    </button>
                  )}
                </div>

                <ParkingSlotGrid
                  data={spacesMap}
                  selectedSpaceId={selectedSpaceId}
                  selectedFloorId={availability?.has_floors_zones ? selectedFloorId : undefined}
                  selectedZoneId={availability?.has_floors_zones ? selectedZoneId : undefined}
                  hideScopeSelectors={Boolean(availability?.has_floors_zones)}
                  durationMinutes={availability?.duration_minutes ?? initialDurationMinutes}
                  onSelectSpace={(slot: ParkingSpaceSlot | null) => {
                    if (slot) {
                      setScopeExplicitlyAll(false);
                      setSelectedSpaceId(slot.id);
                      setSelectedSpaceCode(slot.space_code);
                      if (slot.floor_id !== null) setSelectedFloorId(slot.floor_id);
                      setSpacesReserved(1);
                    } else {
                      setSelectedSpaceId(null);
                      setSelectedSpaceCode(null);
                    }
                  }}
                />

                {selectedSpaceId === null && (
                  <div className="mt-3 flex items-start gap-2 rounded-lg border border-cyan-200 bg-cyan-50/80 px-3 py-2 text-xs text-[#101828]">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#008C99]" />
                    <span>
                      Tap any <strong className="text-[#15803D]">GREEN available slot</strong> (e.g., P01, P02) above to select it and proceed to Booking Review.
                    </span>
                  </div>
                )}
              </div>

              {actionError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setActionError(null);
                    setStep('configure');
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs font-semibold text-[#101828] hover:bg-[#F5F7FA]"
                >
                  Back
                </button>

                <button
                  type="button"
                  disabled={
                    availLoading ||
                    !availability?.is_bookable ||
                    selectedSpaceId === null
                  }
                  onClick={() => {
                    setActionError(null);
                    setStep('review');
                  }}
                  className="inline-flex items-center gap-2 rounded-lg bg-[#101828] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D2939] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5 text-[#00D4E5]" />
                  {selectedSpaceCode
                    ? `Review Booking Details (Bay ${selectedSpaceCode})`
                    : 'Select an Available Slot to Continue'}
                </button>
              </div>
            </div>
          )}

          {step === 'review' && (
            <div className="space-y-5">
              {/* Review Booking Details Summary */}
              <div className="rounded-xl border border-slate-200 bg-[#F5F7FA] p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-[#008C99]">
                      Booking Review
                    </span>
                    <h3 className="mt-0.5 text-sm font-bold text-[#101828]">{lot.name}</h3>
                  </div>
                  {selectedSlotDetail ? (
                    <span className="rounded-lg border border-blue-300 bg-blue-600 px-3 py-1 font-mono text-xs font-bold text-white">
                      Bay {selectedSlotDetail.space_code}
                    </span>
                  ) : (
                    <span className="rounded-lg border border-slate-300 bg-white px-3 py-1 font-mono text-xs font-semibold text-[#101828]">
                      {spacesReserved} {spacesReserved > 1 ? 'Spaces' : 'Space'}
                    </span>
                  )}
                </div>

                <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <div>
                    <span className="text-slate-500">Arrival</span>
                    <p className="mt-0.5 font-mono font-semibold text-[#101828]">
                      {new Date(`${startTimeInput}:00`).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Departure</span>
                    <p className="mt-0.5 font-mono font-semibold text-[#101828]">
                      {new Date(`${endTimeInput}:00`).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Vehicle</span>
                    <p className="mt-0.5 font-semibold capitalize text-[#101828]">
                      {vehicleType}
                      {vehicleNumber.trim() ? ` · ${vehicleNumber.trim().toUpperCase()}` : ''}
                    </p>
                  </div>
                  {(availability?.selected_floor_name || selectedSlotDetail?.floor_name) && (
                    <div>
                      <span className="text-slate-500">Floor</span>
                      <p className="mt-0.5 font-semibold text-[#101828]">
                        {selectedSlotDetail?.floor_name || availability?.selected_floor_name}
                      </p>
                    </div>
                  )}
                  {(availability?.selected_zone_name || selectedSlotDetail?.zone_name) && (
                    <div>
                      <span className="text-slate-500">Parking Zone</span>
                      <p className="mt-0.5 font-semibold text-[#101828]">
                        {selectedSlotDetail?.zone_name || availability?.selected_zone_name}
                      </p>
                    </div>
                  )}
                  {selectedSlotDetail && (
                    <div>
                      <span className="text-slate-500">Selected Slot Details</span>
                      <p className="mt-0.5 font-semibold text-[#101828]">
                        <span className="font-mono">{selectedSlotDetail.space_code}</span>
                        {selectedSlotDetail.row_label ? ` (${selectedSlotDetail.row_label})` : ''} ·{' '}
                        {selectedSlotDetail.vehicle_type === 'both'
                          ? 'Car & Bike'
                          : `${selectedSlotDetail.vehicle_type} only`}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {availLoading ? (
                <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
              ) : availError ? (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{availError}</span>
                </div>
              ) : availability ? (
                <div className="space-y-4">
                  {!availability.is_bookable && availability.unavailable_reason && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                      <span>{availability.unavailable_reason}</span>
                    </div>
                  )}

                  {/* Loyalty & Reward Points Redemption Control */}
                  {authUser && (
                    <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Award className="h-4 w-4 text-[#008C99]" />
                          <span className="font-semibold capitalize text-[#101828]">
                            {availability.pricing.membership_tier} Membership
                            {availability.pricing.membership_discount_pct > 0
                              ? ` (${availability.pricing.membership_discount_pct}% auto discount)`
                              : ''}
                          </span>
                        </div>
                        <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#101828] tabular-nums">
                          <Coins className="h-3.5 w-3.5 text-[#008C99]" />
                          {authUser.reward_points_balance} pts available
                        </span>
                      </div>

                      {authUser.reward_points_balance >= 10 && maxRedeemablePts >= 10 ? (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                          <div className="flex items-center gap-2">
                            <label htmlFor="redeem-points-input" className="font-medium text-slate-700">
                              Redeem Points (100 pts = ₹10):
                            </label>
                            <input
                              id="redeem-points-input"
                              type="number"
                              min={0}
                              max={maxRedeemablePts}
                              value={redeemPoints}
                              onChange={(e) => {
                                const val = Math.max(
                                  0,
                                  Math.min(maxRedeemablePts, Math.floor(Number(e.target.value) || 0)),
                                );
                                setRedeemPoints(val);
                              }}
                              className="w-24 rounded-md border border-slate-200 bg-[#F5F7FA] px-2.5 py-1 font-mono text-xs font-semibold text-[#101828] focus:border-[#00B8C8] focus:bg-white focus:outline-none"
                            />
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setRedeemPoints(0)}
                              className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-[#F5F7FA]"
                            >
                              Clear
                            </button>
                            <button
                              type="button"
                              onClick={() => setRedeemPoints(maxRedeemablePts)}
                              className="rounded border border-[#00B8C8] bg-[#00D4E5]/10 px-2 py-1 text-[11px] font-semibold text-[#008C99] hover:bg-[#00D4E5]/20"
                            >
                              Use Max ({maxRedeemablePts} pts)
                            </button>
                          </div>
                        </div>
                      ) : (
                        <p className="mt-2 text-[11px] text-slate-500">
                          {authUser.reward_points_balance < 10
                            ? 'Earn at least 10 reward points on completed stays to redeem credits toward parking charges.'
                            : 'Minimum 10 points required when eligible parking charge covers ₹1.00+.'}
                        </p>
                      )}

                      {invalidPartialPoints && (
                        <p className="mt-1.5 text-[11px] font-semibold text-[#DC2626]">
                          Enter 0 or at least 10 points to apply a reward credit.
                        </p>
                      )}
                    </div>
                  )}

                  {/* Transparent Price Breakdown */}
                  <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
                    <div className="flex items-center justify-between text-slate-600">
                      <span>
                        Base Parking Charge (₹{availability.pricing.price_per_hour}/hr ×{' '}
                        {(availability.pricing.duration_minutes / 60).toFixed(2)}h ×{' '}
                        {availability.pricing.spaces_reserved}{' '}
                        {availability.pricing.spaces_reserved > 1 ? 'spaces' : 'space'})
                      </span>
                      <span className="font-mono font-semibold text-[#101828] tabular-nums">
                        ₹{availability.pricing.base_parking_amount_inr.toFixed(2)}
                      </span>
                    </div>
                    {availability.pricing.membership_discount_inr > 0 && (
                      <div className="mt-1.5 flex items-center justify-between text-[#16A34A]">
                        <span className="capitalize">
                          {availability.pricing.membership_tier} Tier Discount (
                          {availability.pricing.membership_discount_pct}%)
                        </span>
                        <span className="font-mono font-semibold tabular-nums">
                          -₹{availability.pricing.membership_discount_inr.toFixed(2)}
                        </span>
                      </div>
                    )}
                    {availability.pricing.points_discount_inr > 0 && (
                      <div className="mt-1.5 flex items-center justify-between text-[#008C99]">
                        <span>
                          Reward Points Credit ({availability.pricing.points_redeemed} pts)
                        </span>
                        <span className="font-mono font-semibold tabular-nums">
                          -₹{availability.pricing.points_discount_inr.toFixed(2)}
                        </span>
                      </div>
                    )}
                    <div className="mt-2 flex items-center justify-between text-slate-700">
                      <span>Net Parking Charge (Owner Payout)</span>
                      <span className="font-mono font-semibold text-[#101828] tabular-nums">
                        ₹{availability.pricing.parking_amount_inr.toFixed(2)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-slate-600">
                      <span>ParkPulse Convenience Fee ({availability.pricing.convenience_fee_label})</span>
                      <span className="font-mono font-semibold text-[#101828] tabular-nums">
                        ₹{availability.pricing.convenience_fee_inr.toFixed(2)}
                      </span>
                    </div>
                    <div className="mt-2.5 flex items-center justify-between border-t border-slate-200 pt-2.5 text-sm font-bold text-[#101828]">
                      <span>Total Payable (Test Mode)</span>
                      <span className="font-mono tabular-nums text-[#008C99]">
                        ₹{availability.pricing.total_amount_inr.toFixed(2)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-[11px] text-slate-500">
                      Facility owner receives ₹{availability.pricing.owner_payout_inr.toFixed(2)} · ParkPulse fee ₹
                      {availability.pricing.parkpulse_revenue_inr.toFixed(2)} ·{' '}
                      <strong className="text-[#16A34A]">
                        Est. +{availability.pricing.estimated_points_earned} reward pts
                      </strong>{' '}
                      earned on stay completion.
                    </p>
                  </div>

                  {/* Free Cancellation Deadline & Policy */}
                  <div className="flex items-start gap-2 rounded-lg border border-cyan-200 bg-cyan-50/70 px-3.5 py-2.5 text-xs text-[#101828]">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#008C99]" />
                    <div>
                      <p className="font-semibold">
                        Free cancellation until{' '}
                        <span className="font-mono text-[#008C99]">
                          {new Date(availability.free_cancellation_deadline).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>{' '}
                        ({availability.cancellation_policy.free_cancellation_minutes_before} min before arrival)
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-600">
                        Late cancellations incur {availability.cancellation_policy.late_cancellation_fee_pct}% of the parking charge (max ₹
                        {availability.cancellation_policy.late_cancellation_max_fee_inr.toFixed(0)}; convenience fee excluded from penalty).
                      </p>
                    </div>
                  </div>
                </div>
              ) : null}

              {isEmailUnverified && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950">
                  <p className="font-semibold">Verify your email address before booking</p>
                  <p className="mt-1 text-amber-900">
                    Confirm the verification link sent to <strong>{authUser?.email}</strong> to hold spaces and complete payment.
                  </p>
                  {resendVerifyFeedback && (
                    <p className="mt-1.5 font-medium text-[#101828]">{resendVerifyFeedback}</p>
                  )}
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={resendVerifyLoading}
                      onClick={handleModalResendVerification}
                      className="rounded-md border border-amber-300 bg-white px-2.5 py-1 font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-50"
                    >
                      {resendVerifyLoading ? 'Sending...' : 'Resend Verification Email'}
                    </button>
                    <button
                      type="button"
                      onClick={handleModalRefreshVerification}
                      className="rounded-md bg-[#101828] px-2.5 py-1 font-semibold text-white hover:bg-[#1D2939]"
                    >
                      I&apos;ve Verified — Refresh
                    </button>
                  </div>
                </div>
              )}

              {actionError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setActionError(null);
                    setStep(hasNumberedSlotFlow ? 'select_slot' : 'configure');
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs font-semibold text-[#101828] hover:bg-[#F5F7FA]"
                >
                  Back
                </button>

                {!authUser ? (
                  <button
                    type="button"
                    onClick={onRequireAuth}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#101828] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#1D2939]"
                  >
                    <Lock className="h-3.5 w-3.5 text-[#00D4E5]" />
                    Sign In to Hold &amp; Book
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      isEmailUnverified ||
                      actionLoading ||
                      availLoading ||
                      !availability?.is_bookable ||
                      invalidPartialPoints ||
                      (slotSelectionRequired && selectedSpaceId === null)
                    }
                    onClick={handleCreateHold}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#101828] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D2939] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Clock className="h-3.5 w-3.5 text-[#00D4E5]" />
                    {isEmailUnverified
                      ? 'Verify Email Required to Book'
                      : actionLoading
                        ? 'Reserving Hold...'
                        : selectedSpaceCode
                          ? `Hold Bay ${selectedSpaceCode} for 10 Min & Continue`
                          : 'Hold Spaces for 10 Min & Continue'}
                  </button>
                )}
              </div>
            </div>
          )}

          {step === 'hold' && activeHold && (
            <div className="space-y-5">
              {/* Hold Status / Countdown Banner */}
              {isHoldStillValid ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#00B8C8]/40 bg-[#00D4E5]/10 px-4 py-3">
                  <div>
                    <p className="text-xs font-bold text-[#101828]">
                      Temporary Capacity Hold Active · Ref {activeHold.booking_reference}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-600">
                      {activeHold.spaces_reserved} {activeHold.spaces_reserved > 1 ? 'spaces' : 'space'} locked exclusively for you while completing checkout
                      {activeHold.floor_name && activeHold.zone_name
                        ? ` · ${activeHold.floor_name} — ${activeHold.zone_name}`
                        : ''}
                      {activeHold.space_code ? ` · Bay ${activeHold.space_code}` : ''}
                      .
                    </p>
                  </div>
                  <div className="rounded-lg bg-[#101828] px-3 py-1.5 text-center text-white">
                    <span className="block text-[10px] uppercase tracking-wide text-slate-300">
                      Hold Expires
                    </span>
                    <span className="font-mono text-base font-bold tabular-nums text-[#00D4E5]">
                      {formatCountdown(holdCountdownMs)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950">
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                  <div>
                    <p className="font-semibold">
                      Hold {activeHold.status === 'failed' ? 'Released After Payment Failure' : activeHold.status === 'cancelled' ? 'Cancelled' : 'Expired'}
                    </p>
                    <p className="mt-0.5">
                      {paymentMessage || 'This temporary hold is no longer active and its reserved capacity has been released.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Hold Summary & Breakdown */}
              <div className="rounded-xl border border-slate-200 bg-[#F5F7FA] p-4 text-xs">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div>
                    <span className="text-slate-500">Arrival</span>
                    <p className="mt-0.5 font-mono font-semibold text-[#101828]">
                      {new Date(activeHold.start_time).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Departure</span>
                    <p className="mt-0.5 font-mono font-semibold text-[#101828]">
                      {new Date(activeHold.end_time).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Vehicle</span>
                    <p className="mt-0.5 font-semibold capitalize text-[#101828]">
                      {activeHold.vehicle_type}
                      {activeHold.vehicle_number ? ` · ${activeHold.vehicle_number}` : ''}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Spaces</span>
                    <p className="mt-0.5 font-mono font-semibold text-[#101828]">
                      {activeHold.spaces_reserved}
                    </p>
                  </div>
                </div>

                <div className="mt-3 space-y-1.5 border-t border-slate-200 pt-3">
                  {activeHold.membership_discount_inr > 0 && (
                    <div className="flex justify-between text-[#16A34A]">
                      <span className="capitalize">
                        {activeHold.membership_tier_snapshot} Tier Discount (
                        {activeHold.membership_discount_pct}%)
                      </span>
                      <span className="font-mono font-semibold tabular-nums">
                        -₹{activeHold.membership_discount_inr.toFixed(2)}
                      </span>
                    </div>
                  )}
                  {activeHold.points_discount_inr > 0 && (
                    <div className="flex justify-between text-[#008C99]">
                      <span>Points Redeemed ({activeHold.points_redeemed} pts)</span>
                      <span className="font-mono font-semibold tabular-nums">
                        -₹{activeHold.points_discount_inr.toFixed(2)}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between text-slate-600">
                    <span>Net Parking Charges (Owner Payout)</span>
                    <span className="font-mono font-semibold text-[#101828] tabular-nums">
                      ₹{activeHold.parking_amount_inr.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>ParkPulse Convenience Fee</span>
                    <span className="font-mono font-semibold text-[#101828] tabular-nums">
                      ₹{activeHold.convenience_fee_inr.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 pt-2 text-sm font-bold text-[#101828]">
                    <span>Total Payable</span>
                    <span className="font-mono tabular-nums text-[#008C99]">
                      ₹{activeHold.total_amount_inr.toFixed(2)}
                    </span>
                  </div>
                  <p className="pt-1 text-[11px] text-slate-600">
                    Free cancellation until{' '}
                    <span className="font-mono font-semibold text-[#101828]">
                      {new Date(activeHold.free_cancellation_deadline).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </p>
                </div>
              </div>

              {/* Razorpay & Test-Mode Payment Selector */}
              {isHoldStillValid && (
                <div className="space-y-4">
                  {paymentConfig?.razorpay_enabled && (
                    <div className="space-y-3 rounded-xl border border-cyan-200 bg-cyan-50/50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <ShieldCheck className="h-4 w-4 text-[#008C99]" />
                          <span className="text-xs font-bold text-[#101828]">
                            Razorpay Checkout (Test Mode)
                          </span>
                        </div>
                        <span className="rounded border border-cyan-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-[#008C99]">
                          Server HMAC Verified
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-600">
                        Creates a secure Razorpay test order in INR and verifies the checkout signature before confirming your QR pass.
                      </p>
                      <button
                        type="button"
                        disabled={actionLoading}
                        onClick={handleRazorpayCheckout}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#101828] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#1D2939] disabled:opacity-50"
                      >
                        <CreditCard className="h-4 w-4 text-[#00D4E5]" />
                        {actionLoading
                          ? 'Opening Razorpay...'
                          : `Pay ₹${activeHold.total_amount_inr.toFixed(2)} via Razorpay (Test Mode)`}
                      </button>
                    </div>
                  )}

                  {(paymentConfig?.fallback_simulated_enabled ?? true) ? (
                    <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-[#101828]">
                          {paymentConfig?.razorpay_enabled
                            ? 'Local Demonstration Fallback (Simulated Test Mode)'
                            : 'Simulated Payment Method (Test Mode)'}
                        </span>
                        <span className="rounded bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                          No real money charged
                        </span>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        {[
                          { id: 'test_upi', label: 'Test UPI', icon: Smartphone },
                          { id: 'test_card', label: 'Test Card', icon: CreditCard },
                          { id: 'test_wallet', label: 'Test Wallet', icon: Wallet },
                        ].map(({ id, label, icon: Icon }) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => setPaymentMethod(id as PaymentMethodType)}
                            className={`flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2.5 text-xs font-semibold transition-colors ${
                              paymentMethod === id
                                ? 'border-[#101828] bg-[#101828] text-white'
                                : 'border-slate-200 bg-[#F5F7FA] text-slate-700 hover:bg-white'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5" />
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    !paymentConfig?.razorpay_enabled && (
                      <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                        <span>
                          {paymentConfig?.notice ||
                            'Simulated payments are disabled in production and Razorpay Test Mode keys are not configured.'}
                        </span>
                      </div>
                    )
                  )}
                </div>
              )}

              {paymentMessage && isHoldStillValid && (
                <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-[#F5F7FA] px-3.5 py-2.5 text-xs text-slate-700">
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#008C99]" />
                  <span>{paymentMessage}</span>
                </div>
              )}

              {actionError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
                {isHoldStillValid ? (
                  <>
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={handleCancelHold}
                      className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-[#F5F7FA] disabled:opacity-50"
                    >
                      Cancel Hold
                    </button>

                    {(paymentConfig?.fallback_simulated_enabled ?? true) && (
                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          disabled={actionLoading}
                          onClick={() => handlePayment('fail')}
                          className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                        >
                          Simulate Failure
                        </button>
                        <button
                          type="button"
                          disabled={actionLoading}
                          onClick={() => handlePayment('success')}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[#101828] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1D2939] disabled:opacity-50"
                        >
                          <ShieldCheck className="h-3.5 w-3.5 text-[#00D4E5]" />
                          {actionLoading ? 'Processing...' : 'Pay & Confirm (Test Success)'}
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex w-full items-center justify-end gap-3">
                    <button
                      type="button"
                      onClick={onClose}
                      className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-[#101828]"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveHold(null);
                        setPaymentMessage(null);
                        setActionError(null);
                        setStep('configure');
                      }}
                      className="rounded-lg bg-[#101828] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1D2939]"
                    >
                      Start Fresh Hold
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {step === 'confirmed' && activeHold && (
            <div className="space-y-5">
              <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-emerald-950">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#16A34A]" />
                <div>
                  <h3 className="text-sm font-bold">
                    Reservation Confirmed (
                    {activeHold.payment_gateway === 'razorpay' ? 'Razorpay Test Mode' : 'Test Mode'})
                  </h3>
                  <p className="mt-0.5 text-xs text-emerald-900">
                    Booking <strong className="font-mono">{activeHold.booking_reference}</strong> is confirmed
                    {activeHold.payment_reference ? ` · Receipt ${activeHold.payment_reference}` : ''}
                    {activeHold.razorpay_order_id ? ` · Order ${activeHold.razorpay_order_id}` : ''}. Present this QR pass at the facility gate.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                {activeHold.qr_token && (
                  <QrCodeDisplay
                    value={activeHold.qr_token}
                    bookingReference={activeHold.booking_reference}
                    size={180}
                  />
                )}

                <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-[#F5F7FA] p-4 text-xs">
                  <div className="space-y-2.5">
                    <div>
                      <span className="text-slate-500">Booking Reference</span>
                      <p className="font-mono text-sm font-bold text-[#101828]">
                        {activeHold.booking_reference}
                      </p>
                    </div>
                    <div>
                      <span className="text-slate-500">Reserved Window</span>
                      <p className="font-mono font-semibold text-[#101828]">
                        {new Date(activeHold.start_time).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}{' '}
                        →{' '}
                        {new Date(activeHold.end_time).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </p>
                    </div>
                    <div>
                      <span className="text-slate-500">Spaces &amp; Vehicle</span>
                      <p className="font-semibold capitalize text-[#101828]">
                        {activeHold.spaces_reserved}{' '}
                        {activeHold.spaces_reserved > 1 ? 'spaces' : 'space'} · {activeHold.vehicle_type}
                        {activeHold.vehicle_number ? ` (${activeHold.vehicle_number})` : ''}
                      </p>
                    </div>
                    {(activeHold.space_code || (activeHold.floor_name && activeHold.zone_name)) && (
                      <div>
                        <span className="text-slate-500">Allocated Location</span>
                        <p className="font-semibold text-[#101828]">
                          {activeHold.space_code ? `Bay ${activeHold.space_code}` : ''}
                          {activeHold.space_code && activeHold.floor_name ? ' · ' : ''}
                          {activeHold.floor_name && activeHold.zone_name
                            ? `${activeHold.floor_name} · ${activeHold.zone_name}`
                            : ''}
                          {activeHold.allocation_mode === 'auto_zone'
                            ? ' (Smart Auto-Assigned)'
                            : activeHold.allocation_mode === 'selected_zone'
                              ? ' (Selected)'
                              : activeHold.allocation_mode === 'numbered_space'
                                ? ' (Selected Bay)'
                                : ''}
                        </p>
                      </div>
                    )}
                    <div>
                      <span className="text-slate-500">Free Cancellation Until</span>
                      <p className="font-mono font-semibold text-[#008C99]">
                        {new Date(activeHold.free_cancellation_deadline).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </p>
                    </div>
                  </div>

                  <div className="mt-4 space-y-1 border-t border-slate-200 pt-3">
                    {activeHold.membership_discount_inr > 0 && (
                      <div className="flex justify-between text-[#16A34A]">
                        <span className="capitalize">{activeHold.membership_tier_snapshot} Savings</span>
                        <span className="font-mono font-semibold tabular-nums">
                          -₹{activeHold.membership_discount_inr.toFixed(2)}
                        </span>
                      </div>
                    )}
                    {activeHold.points_discount_inr > 0 && (
                      <div className="flex justify-between text-[#008C99]">
                        <span>Points Credit ({activeHold.points_redeemed} pts)</span>
                        <span className="font-mono font-semibold tabular-nums">
                          -₹{activeHold.points_discount_inr.toFixed(2)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between text-slate-600">
                      <span>Parking Amount</span>
                      <span className="font-mono font-semibold tabular-nums">
                        ₹{activeHold.parking_amount_inr.toFixed(2)}
                      </span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Convenience Fee</span>
                      <span className="font-mono font-semibold tabular-nums">
                        ₹{activeHold.convenience_fee_inr.toFixed(2)}
                      </span>
                    </div>
                    <div className="flex justify-between pt-1 text-sm font-bold text-[#101828]">
                      <span>Paid (Test Mode)</span>
                      <span className="font-mono text-[#008C99] tabular-nums">
                        ₹{activeHold.total_amount_inr.toFixed(2)}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-[#101828] hover:bg-[#F5F7FA]"
                >
                  Done
                </button>
                <button
                  type="button"
                  onClick={onViewMyBookings}
                  className="rounded-lg bg-[#101828] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1D2939]"
                >
                  Open My Bookings
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
