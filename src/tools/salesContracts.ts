import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { errorMessage } from '../utils/errors.js';

export async function purchaseContractTool(
  clientId: string,
  contractId: number,
  startDate: string,
  firstPaymentOccurs?: 'StartDate' | 'UponSale' | 'BillingDate',
  clientSignature?: string,
  promotionCode?: string,
  locationId?: number,
  useAccountCredit?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  success: boolean;
  clientContractId?: number | null;
  clientId?: string;
  contractId?: number;
  locationId?: number;
  totals?: { subTotal: number; discount: number; tax: number; total: number };
  paymentProcessingFailures?: Array<{ type: string; message: string; authenticationRedirectUrl?: string }>;
  message: string;
}> {
  const flagRefusal = nonBooleanFlagRefusal({ useAccountCredit });
  if (flagRefusal) return { success: false, message: flagRefusal };

  try {
    const response = await client.post<any>('/sale/purchasecontract', {
      ClientId: clientId,
      ContractId: contractId,
      StartDate: startDate,
      FirstPaymentOccurs: firstPaymentOccurs || 'StartDate',
      ClientSignature: clientSignature,
      PromotionCode: promotionCode,
      LocationId: locationId,
      UseAccountCredit: useAccountCredit,
    });

    return {
      success: true,
      clientContractId: response.ClientContractId ?? null,
      clientId: response.ClientId,
      contractId: response.ContractId,
      locationId: response.LocationId,
      totals: response.Totals
        ? {
            subTotal: response.Totals.SubTotal,
            discount: response.Totals.Discount,
            tax: response.Totals.Tax,
            total: response.Totals.Total,
          }
        : undefined,
      paymentProcessingFailures: response.PaymentProcessingFailures?.map((failure: any) => ({
        type: failure.Type,
        message: failure.Message,
        authenticationRedirectUrl: failure.AuthenticationRedirectUrl,
      })),
      message: 'Contract purchased successfully',
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to purchase contract'),
    };
  }
}

interface ContractOffer {
  id: number;
  name: string;
  description?: string;
  assignsMembershipId?: number;
  assignsMembershipName?: string;
  soldOnline: boolean;
  agreementTerms?: string;
  autopaySchedule?: {
    frequencyType: string;
    frequencyValue?: number;
    frequencyTimeUnit?: string;
    recurringPaymentAmountTotal?: number;
  };
  introOffer?: string;
}

export async function getContractsTool(
  locationId: number,
  contractIds?: number[],
  soldOnline?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  contracts: ContractOffer[];
  totalContracts: number;
}> {
  const { items: contractRows, totalResults } = await fetchAllPages<any>(
    client,
    '/sale/contracts',
    {
      LocationId: locationId,
      ContractIds: contractIds,
      SoldOnline: soldOnline,
    },
    'Contracts'
  );

  const contracts = contractRows.map((contract: any): ContractOffer => ({
    id: contract.Id,
    name: contract.Name,
    description: contract.Description,
    assignsMembershipId: contract.AssignsMembershipId,
    assignsMembershipName: contract.AssignsMembershipName,
    soldOnline: contract.SoldOnline,
    agreementTerms: contract.AgreementTerms,
    autopaySchedule: contract.AutopaySchedule ? {
      frequencyType: contract.AutopaySchedule.FrequencyType,
      frequencyValue: contract.AutopaySchedule.FrequencyValue,
      frequencyTimeUnit: contract.AutopaySchedule.FrequencyTimeUnit,
      recurringPaymentAmountTotal: contract.RecurringPaymentAmountTotal,
    } : undefined,
    introOffer: contract.IntroOffer,
  }));

  return {
    contracts,
    totalContracts: totalResults || contracts.length,
  };
}
