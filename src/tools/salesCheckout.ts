import { DEFAULT_PAGE_SIZE, fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, type SimpleCache } from '../cache/index.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { errorMessage } from '../utils/errors.js';
import {
  lookupAppointmentsForClient,
  ownedAppointmentRow,
  OWNERSHIP_LOOKBACK_DAYS,
} from './appointmentManagement.js';

type TipAmount = number;
type CustomPaymentMethodId = number;
type StoredCardLastFour = string;

interface CheckoutItem {
  item: {
    type: 'Service' | 'Product' | 'Package' | 'Tip';
    metadata: {
      id: number;
      name?: string;
      amount?: TipAmount;
    };
  };
  quantity: number;
  appointmentIds?: number[];
  discountAmount?: number;
  appointmentBookingRequests?: Array<{
    staffId: number;
    locationId: number;
    sessionTypeId: number;
    startDateTime: string;
    notes?: string;
  }>;
}

interface CheckoutPayment {
  type: 'Cash' | 'Check' | 'CreditCard' | 'Comp' | 'Custom' | 'StoredCard';
  metadata: {
    amount: number;
    id?: CustomPaymentMethodId;
    notes?: string;
    lastFour?: StoredCardLastFour;
    cardholderName?: string;
    billingAddress?: string;
    billingCity?: string;
    billingState?: string;
    billingPostalCode?: string;
  };
}

type CheckoutFlags = { test: unknown; sendEmail: unknown; inStore: unknown };

function refusalForNonBooleanFlags(flags: CheckoutFlags): string | undefined {
  const refusal = nonBooleanFlagRefusal(flags);
  return refusal && `${refusal}; nothing was charged.`;
}

function refusalForCustomPaymentsWithoutId(payments: CheckoutPayment[]): string | undefined {
  const withoutId = payments.filter(
    (payment) => payment.type === 'Custom' && !(Number.isInteger(payment.metadata?.id) && payment.metadata.id! > 0)
  );
  return withoutId.length > 0
    ? 'A Custom payment needs metadata.id, a positive integer from getCustomPaymentMethods; nothing was charged.'
    : undefined;
}

function refusalForDiscountsThatCouldRaiseAPrice(items: CheckoutItem[]): string | undefined {
  const invalid = items.filter(
    (item) =>
      item.discountAmount !== undefined &&
      !(typeof item.discountAmount === 'number' && Number.isFinite(item.discountAmount) && item.discountAmount >= 0)
  );
  return invalid.length > 0
    ? `discountAmount must be a non-negative number (got ${invalid.map((item) => JSON.stringify(item.discountAmount)).join(', ')}); nothing was charged.`
    : undefined;
}

async function refusalUnlessClientOwnsEveryAppointment(
  items: CheckoutItem[],
  clientId: string,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<string | undefined> {
  const appointmentIds = [...new Set(items.flatMap((item) => item.appointmentIds ?? []))];
  if (appointmentIds.length === 0) return undefined;
  const invalid = appointmentIds.filter((id) => !Number.isInteger(id) || id <= 0);
  if (invalid.length > 0) {
    return `Appointment id(s) ${invalid.map((id) => JSON.stringify(id)).join(', ')} are not positive integers; nothing was charged.`;
  }
  const lookup = await lookupAppointmentsForClient(client, cache, clientId, appointmentIds, OWNERSHIP_LOOKBACK_DAYS);
  if (!lookup.ok) {
    return `Could not verify the appointments (${lookup.reason}); nothing was charged.`;
  }
  const refused = appointmentIds
    .map((id) => ({ id, owned: ownedAppointmentRow(lookup.rows, id, clientId) }))
    .filter((entry) => 'reason' in entry.owned)
    .map((entry) => `${entry.id}: ${(entry.owned as { reason: string }).reason}`);
  return refused.length > 0 ? `Appointment(s) failed verification (${refused.join('; ')}); nothing was charged.` : undefined;
}

const ITEM_TYPES_SOLD_BY_ID = new Set<string>(['Service', 'Product', 'Package']);

function itemSentWithOnlyItsIdOrTipAmount(
  item: CheckoutItem['item']
): { Type: string; Metadata: Record<string, unknown> } | undefined {
  if (item.type === 'Tip') return { Type: 'Tip', Metadata: { Amount: item.metadata.amount } };
  if (ITEM_TYPES_SOLD_BY_ID.has(item.type)) return { Type: item.type, Metadata: { Id: item.metadata.id } };
  return undefined;
}

function cartItemPayload(item: CheckoutItem): any {
  const baseItem: any = {
    Quantity: item.quantity,
  };

  const sentItem = itemSentWithOnlyItsIdOrTipAmount(item.item);
  if (sentItem) baseItem.Item = sentItem;

  if (item.appointmentIds && item.appointmentIds.length > 0) {
    baseItem.AppointmentIds = item.appointmentIds;
  }

  if (item.discountAmount !== undefined) {
    baseItem.DiscountAmount = item.discountAmount;
  }

  if (item.appointmentBookingRequests) {
    baseItem.AppointmentBookingRequests = item.appointmentBookingRequests.map((apt) => ({
      StaffId: apt.staffId,
      LocationId: apt.locationId,
      SessionTypeId: apt.sessionTypeId,
      StartDateTime: apt.startDateTime,
      Notes: apt.notes,
    }));
  }

  return baseItem;
}

function paymentPayload(payment: CheckoutPayment): any {
  const basePayment: any = {
    Type: payment.type,
    Metadata: {
      Amount: payment.metadata.amount,
    },
  };

  if (payment.metadata.notes) {
    basePayment.Metadata.Notes = payment.metadata.notes;
  }

  if (payment.type === 'Custom') {
    basePayment.Metadata.Id = payment.metadata.id;
  }

  if (payment.type === 'StoredCard' && payment.metadata.lastFour) {
    basePayment.Metadata.LastFour = payment.metadata.lastFour;
  }

  if (payment.type === 'CreditCard') {
    if (payment.metadata.cardholderName) {
      basePayment.Metadata.CardholderName = payment.metadata.cardholderName;
    }
    if (payment.metadata.billingAddress) {
      basePayment.Metadata.BillingAddress = payment.metadata.billingAddress;
      basePayment.Metadata.BillingCity = payment.metadata.billingCity;
      basePayment.Metadata.BillingState = payment.metadata.billingState;
      basePayment.Metadata.BillingPostalCode = payment.metadata.billingPostalCode;
    }
  }

  return basePayment;
}

function cartItemSummary(item: any) {
  return {
    id: item.Id,
    name: item.Item?.Name,
    price: item.Item?.Price,
    quantity: item.Quantity,
    discountAmount: item.DiscountAmount,
    taxRate: item.Item?.TaxRate,
    total: lineTotalBeforeDiscount(item),
    ...reconciledAppointmentIds(item.Appointments ?? item.AppointmentIds),
  };
}

function cartSummary(cart: any) {
  return {
    id: cart.Id,
    subTotal: cart.SubTotal,
    taxTotal: cart.TaxTotal,
    discountTotal: cart.DiscountTotal,
    grandTotal: cart.GrandTotal,
    items: (cart.CartItems ?? []).map(cartItemSummary),
  };
}

function appointmentSummary(apt: any) {
  return {
    id: apt.Id,
    status: apt.Status,
    startDateTime: apt.StartDateTime,
    endDateTime: apt.EndDateTime,
    notes: apt.Notes,
  };
}

function checkoutResult(response: any) {
  return {
    success: true,
    shoppingCart: response.ShoppingCart ? cartSummary(response.ShoppingCart) : undefined,
    appointments: response.Appointments?.map(appointmentSummary),
    message: 'Checkout completed successfully',
  };
}

async function checkoutRefusal(
  flags: CheckoutFlags,
  items: CheckoutItem[],
  payments: CheckoutPayment[],
  clientId: string,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<string | undefined> {
  return (
    refusalForNonBooleanFlags(flags) ??
    refusalForCustomPaymentsWithoutId(payments) ??
    refusalForDiscountsThatCouldRaiseAPrice(items) ??
    (await refusalUnlessClientOwnsEveryAppointment(items, clientId, client, cache))
  );
}

export async function checkoutShoppingCartTool(
  clientId: string,
  items: CheckoutItem[],
  payments: CheckoutPayment[],
  inStore: boolean = false,
  promotionCode?: string,
  sendEmail: boolean = true,
  locationId?: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  test: boolean = false
): Promise<{
  success: boolean;
  dryRun?: true;
  shoppingCart?: {
    id: string;
    subTotal: number;
    taxTotal: number;
    discountTotal: number;
    grandTotal: number;
    items: Array<{
      id: number;
      name: string;
      price: number;
      quantity: number;
      discountAmount: number;
      taxRate?: number;
      total: number;
      appointments?: number[];
    }>;
  };
  appointments?: Array<{
    id: number;
    status: string;
    startDateTime: string;
    endDateTime: string;
    notes?: string;
  }>;
  message: string;
}> {
  const refusal = await checkoutRefusal({ test, sendEmail, inStore }, items, payments, clientId, client, cache);
  if (refusal !== undefined) {
    return { success: false, message: refusal };
  }

  try {
    const cartItems = items.map(cartItemPayload);

    const paymentMethods = payments.map(paymentPayload);

    const response = await client.post<any>('/sale/checkoutshoppingcart', {
      ClientId: clientId,
      Items: cartItems,
      Payments: paymentMethods,
      InStore: inStore,
      PromotionCode: promotionCode,
      SendEmail: sendEmail,
      LocationId: locationId,
      ...(test ? { Test: true } : {}),
    });

    const resultWithoutSaleId = checkoutResult(response);
    return test ? dryRunResultWithPaymentsCheckedLocally(resultWithoutSaleId, payments) : resultWithoutSaleId;
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to checkout'),
    };
  }
}

function dryRunResultWithPaymentsCheckedLocally<T extends { shoppingCart?: { grandTotal: number } }>(
  result: T,
  payments: Array<{ metadata: { amount: number } }>
): T & { success: boolean; dryRun: true; message: string } {
  const paid = payments.reduce((sum, payment) => sum + Number(payment.metadata?.amount ?? 0), 0);
  const grandTotal = Number(result.shoppingCart?.grandTotal);
  if (!Number.isFinite(grandTotal)) {
    return { ...result, success: false, dryRun: true, message: 'Dry run: Mindbody returned no GrandTotal, so the payments could not be checked. Nothing was charged.' };
  }
  if (Math.round(paid * 100) !== Math.round(grandTotal * 100)) {
    return {
      ...result,
      success: false,
      dryRun: true,
      message: `Dry run: the payment total (${paid}) does not match the calculated total (${grandTotal}); the real checkout would be refused. Nothing was charged.`,
    };
  }
  return { ...result, success: true, dryRun: true, message: `Dry run: cart validated and payments match the calculated total (${grandTotal}). Nothing was charged or recorded.` };
}

function lineTotalBeforeDiscount(cartItem: any): number {
  return Number(cartItem.Item?.Price ?? 0) * Number(cartItem.Quantity ?? 0);
}

function reconciledAppointmentIds(raw: unknown): { appointments?: number[] } {
  if (!Array.isArray(raw)) return {};
  const ids = raw
    .map((entry: any) => (typeof entry === 'number' ? entry : Number(entry?.Id)))
    .filter((id) => Number.isFinite(id));
  return { appointments: ids };
}

export async function getCustomPaymentMethodsTool(
  client: IMindbodyClient = mindbodyClient
): Promise<{
  paymentMethods: Array<{ id: number; name: string }>;
  totalPaymentMethods: number;
}> {
  const { items, totalResults } = await fetchAllPages<any>(
    client,
    '/sale/custompaymentmethods',
    {},
    'PaymentMethods',
    DEFAULT_PAGE_SIZE,
    { ignoreTotalResults: true }
  );

  const paymentMethods = items.map((method: any) => ({ id: method.Id, name: method.Name }));

  return {
    paymentMethods,
    totalPaymentMethods: totalResults,
  };
}
