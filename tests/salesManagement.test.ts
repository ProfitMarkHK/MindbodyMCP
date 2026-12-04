import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import { SpecValidatingClient, SpecValidationError } from "./spec-validating-client.js";
import {
  getServicesTool,
  getPackagesTool,
  getProductsTool,
  checkoutShoppingCartTool,
  purchaseContractTool,
  getContractsTool,
  getCustomPaymentMethodsTool,
} from "../src/tools/salesManagement.js";
import type { IMindbodyClient } from "../src/api/client.js";
import { SimpleCache } from "../src/cache/index.js";

const spec = JSON.parse(
  readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8")
);

function makeClient(fixture: unknown) {
  return new SpecValidatingClient(spec, fixture);
}

/**
 * `SpecValidatingClient` does not inspect POST bodies, so C-22 and C-23 use
 * this recorder: it captures the exact body sent and replays a spec-shaped
 * response.
 */
class RecordingClient implements IMindbodyClient {
  bodies: Array<{ url: string; data: any }> = [];

  constructor(private readonly response: unknown) {}

  async post<T>(url: string, data?: any, _config?: AxiosRequestConfig): Promise<T> {
    this.bodies.push({ url, data });
    return this.response as T;
  }

  async request<T>(_config: AxiosRequestConfig, _retries?: number): Promise<T> {
    throw new Error("not used");
  }

  async get<T>(_url: string, _config?: AxiosRequestConfig): Promise<T> {
    throw new Error("not used");
  }
}

/**
 * A RecordingClient that also answers the ownership lookup checkout runs before
 * it sends `AppointmentIds`: GET /site/sites, then GET /appointment/staffappointments
 * returning `appointments`. Each instance carries its own cache.
 */
class OwnershipClient extends RecordingClient {
  gets: string[] = [];
  readonly cache = new SimpleCache(5);

  constructor(
    response: unknown,
    private readonly appointments: unknown[],
    private readonly failLookup = false
  ) {
    super(response);
  }

  async get<T>(url: string, _config?: AxiosRequestConfig): Promise<T> {
    this.gets.push(url);
    if (url === "/site/sites") {
      return { Sites: [{ Id: -99, Name: "Stub", TimeZone: "America/Los_Angeles" }], PaginationResponse: { TotalResults: 1 } } as T;
    }
    if (this.failLookup) throw new Error("boom");
    return { Appointments: this.appointments, PaginationResponse: { TotalResults: this.appointments.length } } as T;
  }
}

const OWNED = { Id: 4321, ClientId: "c1", Status: "Booked" };
const FOREIGN = { Id: 8888, ClientId: "someone-else", Status: "Booked" };
const apptItem = (appointmentIds: number[]) => [
  { item: { type: "Service" as const, metadata: { id: 1395 } }, quantity: 1, appointmentIds },
];
const compPayment = [{ type: "Comp" as const, metadata: { amount: 90 } }];

// ---------------------------------------------------------------------------
// C-19 — getServicesTool
// ---------------------------------------------------------------------------

// `Mindbody.PublicApi.Dto.Models.V6.Service`, sandbox shape: no SessionTypeId,
// no Prerequisite on any row.
const serviceFixture = {
  Services: [
    {
      Id: "1001",
      Name: "10 Class Pack",
      Price: 200,
      OnlinePrice: 180,
      TaxIncluded: 0,
      TaxRate: 0.0825,
      ProgramId: 9,
      ProductId: 1395,
      Count: 10,
      Type: "Series",
      ExpirationUnit: "Months",
      ExpirationLength: 6,
      MembershipId: 4,
      // Note: the spec types Service.Priority as the STRING "High"/"Medium"/"Low"
      // while this tool coerces it with Number() and declares it `number`. That
      // mismatch predates C-19 and is out of scope here; the fixture uses a
      // number so the assertion exercises only what C-19 touched.
      Priority: "High",
    },
  ],
};

describe("getServicesTool (C-19)", () => {
  it("maps only real Service fields", async () => {
    const result = await getServicesTool(
      undefined, undefined, undefined, undefined, false, makeClient(serviceFixture)
    );
    expect(result.services).toHaveLength(1);
    expect(result.totalServices).toBe(1);

    const service = result.services[0];
    expect(service.id).toBe(1001);
    expect(service.name).toBe("10 Class Pack");
    expect(service.price).toBe(200);
    expect(service.onlinePrice).toBe(180);
    expect(service.taxIncludedAmount).toBe(0);
    expect(service.taxRate).toBe(0.0825);
    expect(service.programId).toBe(9);
    expect(service.count).toBe(10);
    expect(service.expirationUnit).toBe("Months");
    expect(service.expirationLength).toBe(6);
    expect(service.membershipId).toBe(4);
    // Priority is "High" | "Medium" | "Low" in the spec. The old Number() coercion
    // turned it into NaN.
    expect(service.priority).toBe("High");
  });

  it("omits the phantom sessionTypeId and prerequisite fields entirely", async () => {
    const result = await getServicesTool(
      undefined, undefined, undefined, undefined, false, makeClient(serviceFixture)
    );
    const service = result.services[0] as Record<string, unknown>;
    expect(Object.keys(service)).not.toContain("sessionTypeId");
    expect(Object.keys(service)).not.toContain("prerequisite");
  });

  it("D-7: sends the documented plural SessionTypeIds, which the spec-validating client accepts", async () => {
    const result = await getServicesTool(
      undefined, [23], 1, undefined, false, makeClient(serviceFixture)
    );
    expect(result.services).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// C-20 — getPackagesTool
// ---------------------------------------------------------------------------

// `Mindbody.PublicApi.Dto.Models.V6.Package`:
// { DiscountPercentage, Id, Name, Products[], SellOnline, Services[] }
const packageFixture = {
  Packages: [
    {
      Id: 42,
      Name: "Founders Bundle",
      DiscountPercentage: 15,
      SellOnline: true,
      Services: [
        {
          Id: "1403",
          Name: "Unlimited Month",
          Count: 8,
          Price: 150,
          OnlinePrice: 140,
        },
      ],
      Products: [
        {
          Id: "9001",
          ProductId: 77,
          Name: "Yoga Mat",
          Price: 25,
          OnlinePrice: 25,
        },
      ],
    },
  ],
};

describe("getPackagesTool (C-20)", () => {
  it("maps only real Package fields", async () => {
    const result = await getPackagesTool(1, undefined, undefined, makeClient(packageFixture));
    expect(result.packages).toHaveLength(1);
    expect(result.totalPackages).toBe(1);

    const pkg = result.packages[0];
    expect(pkg.id).toBe(42);
    expect(pkg.name).toBe("Founders Bundle");
    expect(pkg.discountPercentage).toBe(15);
    expect(pkg.sellOnline).toBe(true);
  });

  it("derives classCount and price from Services[]", async () => {
    const result = await getPackagesTool(1, undefined, undefined, makeClient(packageFixture));
    const pkg = result.packages[0];
    expect(pkg.classCount).toBe(8);
    expect(pkg.price).toBe(150);
  });

  it("leaves classCount and price undefined when Services[] is empty", async () => {
    const result = await getPackagesTool(
      1, undefined, undefined, makeClient({ Packages: [{ Id: 7, Name: "Empty", Services: [] }] })
    );
    expect(result.packages[0].classCount).toBeUndefined();
    expect(result.packages[0].price).toBeUndefined();
  });

  it("maps the nested services and products lists", async () => {
    const result = await getPackagesTool(1, undefined, undefined, makeClient(packageFixture));
    expect(result.packages[0].services).toEqual([
      { id: 1403, name: "Unlimited Month", count: 8, price: 150, onlinePrice: 140 },
    ]);
    expect(result.packages[0].products).toEqual([
      { id: "9001", name: "Yoga Mat", price: 25, onlinePrice: 25 },
    ]);
  });

  it("omits the phantom Count/Price/TaxIncluded/Active/ProductId/OnlinePrice package fields", async () => {
    const result = await getPackagesTool(1, undefined, undefined, makeClient(packageFixture));
    const pkg = result.packages[0] as Record<string, unknown>;
    expect(Object.keys(pkg)).not.toContain("taxIncluded");
    expect(Object.keys(pkg)).not.toContain("active");
    expect(Object.keys(pkg)).not.toContain("productId");
    expect(Object.keys(pkg)).not.toContain("onlinePrice");
    expect(Object.keys(pkg)).toContain("classCount");
    expect(Object.keys(pkg)).toContain("price");
  });

  it("no longer sends ClassScheduleId", async () => {
    // The signature is (locationId, packageIds, sellOnline, client); there is no
    // classScheduleId argument to pass, and the request validates cleanly.
    const result = await getPackagesTool(1, [42], true, makeClient(packageFixture));
    expect(result.packages).toHaveLength(1);
  });

  it("rejects a parameter the endpoint does not define", async () => {
    // ClassScheduleId is exactly this: documented nowhere for GET /sale/packages.
    const client = makeClient(packageFixture);
    await expect(
      client.get("/sale/packages", { params: { ClassScheduleId: 999 } })
    ).rejects.toThrow(SpecValidationError);
    await expect(
      client.get("/sale/packages", { params: { ClassScheduleId: 999 } })
    ).rejects.toThrow('Unrecognised query parameter "ClassScheduleId"');
  });

  it("accepts only the documented package filters", async () => {
    const client = makeClient(packageFixture);
    await expect(
      client.get("/sale/packages", { params: { LocationId: 1, PackageIds: [42], SellOnline: true, Limit: 200, Offset: 0 } })
    ).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// C-21 — getProductsTool
// ---------------------------------------------------------------------------

// `Mindbody.PublicApi.Dto.Models.V6.Product`, sandbox shape: ShortDescription /
// LongDescription / CategoryId / SubCategoryId, no Description / Category /
// Subcategory / SellOnline.
const productFixture = {
  Products: [
    {
      Id: "9001",
      ProductId: 77,
      Name: "Manduka Mat",
      Price: 89.95,
      OnlinePrice: 89.95,
      TaxIncluded: 0,
      TaxRate: 0.0825,
      ShortDescription: "Extra-thick mat",
      LongDescription: "A 5mm closed-cell mat with a natural rubber top.",
      CategoryId: 32,
      SubCategoryId: 4,
      SecondaryCategoryId: 9,
      Color: { Id: 3, Name: "Purple" },
      Size: { Id: 2, Name: "Standard" },
    },
  ],
};

describe("getProductsTool (C-21)", () => {
  it("maps ShortDescription, LongDescription and the category ids", async () => {
    const result = await getProductsTool(
      undefined, undefined, undefined, undefined, undefined, makeClient(productFixture)
    );
    expect(result.products).toHaveLength(1);
    expect(result.totalProducts).toBe(1);

    const product = result.products[0];
    expect(product.id).toBe("9001");
    expect(product.name).toBe("Manduka Mat");
    expect(product.price).toBe(89.95);
    expect(product.onlinePrice).toBe(89.95);
    expect(product.description).toBe("Extra-thick mat");
    expect(product.longDescription).toBe("A 5mm closed-cell mat with a natural rubber top.");
    expect(product.categoryId).toBe(32);
    expect(product.subCategoryId).toBe(4);
    expect(product.color).toBe("Purple");
    expect(product.size).toBe("Standard");
    expect(product.taxRate).toBe(0.0825);
    // Product.TaxIncluded is the tax AMOUNT in the spec, so it is reported as a
    // number rather than coerced into a flag.
    expect(product.taxIncludedAmount).toBe(0);
  });

  it("omits category, subcategory and per-row sellOnline", async () => {
    const result = await getProductsTool(
      undefined, undefined, undefined, undefined, undefined, makeClient(productFixture)
    );
    const product = result.products[0] as Record<string, unknown>;
    expect(Object.keys(product)).not.toContain("category");
    expect(Object.keys(product)).not.toContain("subcategory");
    expect(Object.keys(product)).not.toContain("sellOnline");
    expect(Object.keys(product)).toContain("categoryId");
    expect(Object.keys(product)).toContain("subCategoryId");
  });

  it("accepts numeric categoryIds and subCategoryIds", async () => {
    // The spec types request.categoryIds / request.subCategoryIds as integer
    // arrays; number[] is what the tool now takes.
    const result = await getProductsTool(
      undefined, undefined, [32], [4], undefined, makeClient(productFixture)
    );
    expect(result.products).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// C-22 — checkoutShoppingCartTool
// ---------------------------------------------------------------------------

// `CheckoutShoppingCartResponse` -> `CompletedSale.ShoppingCart.CartItems[]`,
// where each `CartItem` is { Item, DiscountAmount, Quantity, Id, VisitIds,
// AppointmentIds, Appointments } and `Item` carries { Id, Name, Count,
// OnlinePrice, Price, TaxRate, ProductId, ProgramId, TaxIncluded }.
const checkoutResponse = {
  ShoppingCart: {
    Id: "cart-1",
    SubTotal: 100,
    DiscountTotal: 10,
    TaxTotal: 8.25,
    GrandTotal: 98.25,
    CartItems: [
      {
        Id: 1,
        Item: {
          Id: 1403,
          Name: "10 Class Pack",
          Count: 10,
          OnlinePrice: 180,
          Price: 100,
          TaxRate: 0.0825,
          ProductId: 1395,
          ProgramId: 9,
          TaxIncluded: 0,
        },
        Quantity: 1,
        DiscountAmount: 10,
        VisitIds: [],
        AppointmentIds: [],
        Appointments: [],
      },
    ],
    Transactions: [],
    SaleId: 555,
  },
  Classes: [],
  Appointments: [],
  Enrollments: [],
};

describe("checkoutShoppingCartTool (C-22)", () => {
  const items = [
    {
      item: { type: "Service" as const, metadata: { id: 1395 } },
      quantity: 1,
    },
  ];
  const payments = [{ type: "Comp" as const, metadata: { amount: 90 } }];

  it("reads name and price from CartItem.Item, not from CartItem", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);

    expect(result.success).toBe(true);
    const item = result.shoppingCart!.items[0];
    expect(item.name).toBe("10 Class Pack");
    expect(item.price).toBe(100);
    expect(item.id).toBe(1);
    expect(item.quantity).toBe(1);
    expect(item.discountAmount).toBe(10);
  });

  it("computes total as price * quantity, before discount", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);
    expect(result.shoppingCart!.items[0].total).toBe(100);
  });

  it("does not let a zero line DiscountAmount hide a cart discount (sandbox shape)", async () => {
    // Observed on -99: 30 line, discountAmount 5 → line DiscountAmount 0, DiscountTotal 5, GrandTotal 25.
    const client = new RecordingClient({
      ShoppingCart: {
        Id: "cart-sbx",
        SubTotal: 30,
        TaxTotal: 0,
        DiscountTotal: 5,
        GrandTotal: 25,
        CartItems: [{ Id: 1, Quantity: 1, DiscountAmount: 0, Item: { Id: 1395, Name: "Nutrition", Price: 30 } }],
      },
    });
    const result = await checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);
    expect(result.shoppingCart!.items[0].total).toBe(30);
    expect(result.shoppingCart!.discountTotal).toBe(5);
    expect(result.shoppingCart!.grandTotal).toBe(25);
  });

  it("passes TaxRate through instead of inventing a line tax", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);
    const item = result.shoppingCart!.items[0] as Record<string, unknown>;
    expect(item.taxRate).toBe(0.0825);
    expect(Object.keys(item)).not.toContain("tax");
  });

  it("keeps the cart envelope totals", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);
    expect(result.shoppingCart!.id).toBe("cart-1");
    expect(result.shoppingCart!.subTotal).toBe(100);
    expect(result.shoppingCart!.discountTotal).toBe(10);
    expect(result.shoppingCart!.taxTotal).toBe(8.25);
    expect(result.shoppingCart!.grandTotal).toBe(98.25);
  });

  it("D-8: still sends AppointmentIds when reconciling", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED]);
    await checkoutShoppingCartTool(
      "c1",
      [{ ...items[0], appointmentIds: [4321] }],
      payments,
      true,
      undefined,
      false,
      1,
      client,
      client.cache
    );
    expect(client.bodies[0].data.Items[0].AppointmentIds).toEqual([4321]);
  });
});

// ---------------------------------------------------------------------------
// D-8 — reconciledAppointmentIds
// ---------------------------------------------------------------------------

describe("reconciledAppointmentIds (D-8)", () => {
  it("reports an empty list, not a failure, when the sandbox reconciles nothing back", async () => {
    // Sandboxed evidence: a committed reconciling sale returns empty
    // Appointments/AppointmentIds. The sale still succeeded.
    const client = new OwnershipClient(checkoutResponse, [OWNED]);
    const result = await checkoutShoppingCartTool(
      "c1",
      [{ item: { type: "Service", metadata: { id: 1395 } }, quantity: 1, appointmentIds: [4321] }],
      [{ type: "Comp", metadata: { amount: 90 } }],
      true,
      undefined,
      false,
      1,
      client,
      client.cache
    );
    expect(result.success).toBe(true);
    expect(result.shoppingCart!.items[0].appointments).toEqual([]);
  });

  it("accepts the documented Appointment[] shape", async () => {
    const withObjects = JSON.parse(JSON.stringify(checkoutResponse));
    withObjects.ShoppingCart.CartItems[0].Appointments = [{ Id: 4321, Status: "Completed" }];
    const client = new RecordingClient(withObjects);
    const result = await checkoutShoppingCartTool(
      "c1",
      [{ item: { type: "Service", metadata: { id: 1395 } }, quantity: 1 }],
      [{ type: "Comp", metadata: { amount: 90 } }],
      true,
      undefined,
      false,
      1,
      client
    );
    expect(result.shoppingCart!.items[0].appointments).toEqual([4321]);
  });
});

// ---------------------------------------------------------------------------
// checkoutShoppingCart — appointmentIds ownership
// ---------------------------------------------------------------------------

describe("checkoutShoppingCartTool — appointmentIds must belong to clientId", () => {
  const run = (client: OwnershipClient, ids: number[]) =>
    checkoutShoppingCartTool("c1", apptItem(ids), compPayment, true, undefined, false, 1, client, client.cache);

  it("refuses another client's appointment and POSTs nothing", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED, FOREIGN]);
    const result = await run(client, [8888]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("8888: not found for this client");
    expect(result.message).not.toContain("someone-else");
    expect(client.bodies).toEqual([]);
  });

  it("refuses a mixed list whole: the owned id is not charged either", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED, FOREIGN]);
    const result = await run(client, [4321, 8888]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("8888");
    expect(result.message).not.toContain("4321:");
    expect(client.bodies).toEqual([]);
  });

  it("treats an id the lookup does not return as not found", async () => {
    const client = new OwnershipClient(checkoutResponse, []);
    const result = await run(client, [4321]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("4321: not found for this client");
    expect(client.bodies).toEqual([]);
  });

  it("refuses non-integer ids before any lookup", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED]);
    const result = await run(client, [4321, 2.5]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("not positive integers");
    expect(client.gets).toEqual([]);
    expect(client.bodies).toEqual([]);
  });

  it("fails closed when the lookup fails", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED], true);
    const result = await run(client, [4321]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("appointment lookup failed");
    expect(client.bodies).toEqual([]);
  });

  it("fails closed when the site timezone is unavailable", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED]);
    client.get = async () => {
      throw new Error("no site");
    };
    const result = await run(client, [4321]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("site timezone unavailable");
    expect(client.bodies).toEqual([]);
  });

  it("proceeds when every id is the client's own, and looks up once", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED, { ...OWNED, Id: 4322 }]);
    const result = await run(client, [4321, 4322]);
    expect(result.success).toBe(true);
    expect(client.bodies).toHaveLength(1);
    expect(client.gets.filter((url) => url === "/appointment/staffappointments")).toHaveLength(1);
  });

  it("makes no lookup when no item carries appointmentIds", async () => {
    const client = new OwnershipClient(checkoutResponse, []);
    const result = await checkoutShoppingCartTool("c1", apptItem([]), compPayment, true, undefined, false, 1, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.gets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// C-23 — purchaseContractTool
// ---------------------------------------------------------------------------

// `PurchaseContractResponse` is FLAT:
// { ClientId, UniqueClientId, LocationId, ContractId, ClientContractId,
//   Totals, PaymentProcessingFailures } — there is no `ClientContract` object.
const purchaseContractResponse = {
  ClientId: "c1",
  UniqueClientId: 987,
  LocationId: 1,
  ContractId: 5,
  ClientContractId: 42,
  Totals: {
    Total: 250,
    TransactionFee: 0,
    SubTotal: 231.48,
    Discount: 0,
    Tax: 18.52,
  },
  PaymentProcessingFailures: [
    {
      Type: "SCAChallenge",
      Message: "Additional authentication required",
      AuthenticationRedirectUrl: "https://example.test/challenge",
    },
  ],
};

describe("purchaseContractTool (C-23)", () => {
  it("reads the flat response instead of a ClientContract object", async () => {
    const client = new RecordingClient(purchaseContractResponse);
    const result = await purchaseContractTool("c1", 5, "2026-01-01", undefined, undefined, undefined, 1, undefined, client);

    expect(result.success).toBe(true);
    expect(result.clientContractId).toBe(42);
    expect(result.contractId).toBe(5);
    expect(result.clientId).toBe("c1");
    expect(result.locationId).toBe(1);
    expect(result.totals).toEqual({ subTotal: 231.48, discount: 0, tax: 18.52, total: 250 });
  });

  it("surfaces paymentProcessingFailures", async () => {
    const client = new RecordingClient(purchaseContractResponse);
    const result = await purchaseContractTool("c1", 5, "2026-01-01", undefined, undefined, undefined, 1, undefined, client);
    expect(result.paymentProcessingFailures).toEqual([
      {
        type: "SCAChallenge",
        message: "Additional authentication required",
        authenticationRedirectUrl: "https://example.test/challenge",
      },
    ]);
  });

  it("sends the documented request body", async () => {
    const client = new RecordingClient(purchaseContractResponse);
    await purchaseContractTool("c1", 5, "2026-01-01", "UponSale", "sig", "PROMO", 1, undefined, client);
    expect(client.bodies[0].url).toBe("/sale/purchasecontract");
    expect(client.bodies[0].data).toEqual({
      ClientId: "c1",
      ContractId: 5,
      StartDate: "2026-01-01",
      FirstPaymentOccurs: "UponSale",
      ClientSignature: "sig",
      PromotionCode: "PROMO",
      LocationId: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// C-24 / C-25 — getContractsTool
// ---------------------------------------------------------------------------

// `Mindbody.PublicApi.Dto.Models.V6.Contract`: no ContractType, no LocationId,
// IntroOffer is a string, AutopaySchedule has exactly three fields.
const contractFixture = {
  Contracts: [
    {
      Id: 5,
      Name: "12 Month Unlimited",
      Description: "Unlimited classes for twelve months",
      AssignsMembershipId: 4,
      AssignsMembershipName: "Unlimited",
      SoldOnline: true,
      ContractItems: [],
      IntroOffer: "NewAndReturningConsumer",
      AutopaySchedule: {
        FrequencyType: "SetNumberOfAutopays",
        FrequencyValue: 1,
        FrequencyTimeUnit: "Monthly",
      },
      NumberOfAutopays: 12,
      AutopayTriggerType: "SetDate",
      AgreementTerms: "Cancel any time with 30 days notice.",
      AutopayEnabled: true,
      FirstPaymentAmountTotal: 250,
      RecurringPaymentAmountTotal: 249,
      TotalContractAmountTotal: 2988,
    },
    {
      Id: 6,
      Name: "No Autopay Plan",
      IntroOffer: "None",
      AutopaySchedule: null,
      SoldOnline: false,
      AutopayEnabled: false,
    },
  ],
};

describe("getContractsTool (C-24)", () => {
  it("validates when locationId is supplied", async () => {
    // locationId is now a required tool parameter, so a call without one does
    // not compile; this asserts the request the tool builds satisfies the spec,
    // which marks request.locationId required.
    const result = await getContractsTool(1, undefined, undefined, makeClient(contractFixture));
    expect(result.contracts).toHaveLength(2);
    expect(result.totalContracts).toBe(2);
  });

  it("the spec marks request.locationId required, and the validator enforces it", async () => {
    const client = makeClient(contractFixture);
    await expect(
      client.get("/sale/contracts", { params: { Limit: 200, Offset: 0 } })
    ).rejects.toThrow(SpecValidationError);
    await expect(
      client.get("/sale/contracts", { params: { Limit: 200, Offset: 0 } })
    ).rejects.toThrow('Missing required query parameter "request.locationId"');
  });

  it("accepts contractIds and soldOnline alongside locationId", async () => {
    const result = await getContractsTool(1, [5, 6], true, makeClient(contractFixture));
    expect(result.contracts).toHaveLength(2);
  });
});

describe("getContractsTool (C-25)", () => {
  it("maps only real Contract fields", async () => {
    const result = await getContractsTool(1, undefined, undefined, makeClient(contractFixture));
    const contract = result.contracts[0];

    expect(contract.id).toBe(5);
    expect(contract.name).toBe("12 Month Unlimited");
    expect(contract.description).toBe("Unlimited classes for twelve months");
    expect(contract.assignsMembershipId).toBe(4);
    expect(contract.assignsMembershipName).toBe("Unlimited");
    expect(contract.soldOnline).toBe(true);
    expect(contract.agreementTerms).toBe("Cancel any time with 30 days notice.");
    expect(contract.introOffer).toBe("NewAndReturningConsumer");
  });

  it("maps the three-field AutopaySchedule with the Contract-level money field", async () => {
    const result = await getContractsTool(1, undefined, undefined, makeClient(contractFixture));
    expect(result.contracts[0].autopaySchedule).toEqual({
      frequencyType: "SetNumberOfAutopays",
      frequencyValue: 1,
      frequencyTimeUnit: "Monthly",
      recurringPaymentAmountTotal: 249,
    });
  });

  it("leaves autopaySchedule undefined when the contract has none", async () => {
    const result = await getContractsTool(1, undefined, undefined, makeClient(contractFixture));
    expect(result.contracts[1].autopaySchedule).toBeUndefined();
    expect(result.contracts[1].introOffer).toBe("None");
  });

  it("omits contractType, locationId and autopaySchedule.paymentAmount", async () => {
    const result = await getContractsTool(1, undefined, undefined, makeClient(contractFixture));
    const contract = result.contracts[0] as Record<string, unknown>;
    expect(Object.keys(contract)).not.toContain("contractType");
    expect(Object.keys(contract)).not.toContain("locationId");

    const schedule = contract.autopaySchedule as Record<string, unknown>;
    expect(Object.keys(schedule)).not.toContain("paymentAmount");
    expect(Object.keys(schedule)).not.toContain("frequency");
    expect(Object.keys(schedule)).not.toContain("duration");
  });
});
describe("getCustomPaymentMethodsTool", () => {
  const methods = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ Id: i + 1, Name: `Method ${i + 1}` }));
  const fixture = (rows: unknown[]) => ({
    PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length },
    PaymentMethods: rows,
  });

  it("returns each method's id and name from a spec-valid request", async () => {
    const result = await getCustomPaymentMethodsTool(
      makeClient(fixture([{ Id: 13, Name: "AMEX (AirWallex)" }, { Id: 14, Name: "Octopus" }]))
    );
    expect(result).toEqual({
      paymentMethods: [
        { id: 13, name: "AMEX (AirWallex)" },
        { id: 14, name: "Octopus" },
      ],
      totalPaymentMethods: 2,
    });
  });

  it("returns every method when the site has more than one page", async () => {
    const result = await getCustomPaymentMethodsTool(makeClient(fixture(methods(250))));
    expect(result.paymentMethods).toHaveLength(250);
    expect(result.paymentMethods[249]).toEqual({ id: 250, name: "Method 250" });
    expect(result.totalPaymentMethods).toBe(250);
  });

  it("returns an empty list for a site with no custom methods", async () => {
    const result = await getCustomPaymentMethodsTool(makeClient(fixture([])));
    expect(result).toEqual({ paymentMethods: [], totalPaymentMethods: 0 });
  });

  it("returns every method when the API reports TotalResults=0 alongside them", async () => {
    // Observed on the -99 sandbox: two rows, PageSize 2, TotalResults 0.
    const result = await getCustomPaymentMethodsTool(
      makeClient({ ...fixture(methods(250)), PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 200, TotalResults: 0 } })
    );
    expect(result.paymentMethods).toHaveLength(250);
    expect(result.totalPaymentMethods).toBe(250);
  });
});

describe("checkoutShoppingCartTool — Custom payments", () => {
  const items = [{ item: { type: "Service" as const, metadata: { id: 16286 } }, quantity: 1 }];

  it("sends the custom method's Id with the amount", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool(
      "c1", items, [{ type: "Custom", metadata: { amount: 1020, id: 13 } }], true, undefined, false, 1, client
    );
    expect(result.success).toBe(true);
    expect(client.bodies[0].data.Payments).toEqual([{ Type: "Custom", Metadata: { Amount: 1020, Id: 13 } }]);
  });

  for (const [label, id] of [["missing", undefined], ["zero", 0], ["fractional", 1.5]] as const) {
    it(`refuses a Custom payment with a ${label} id and sends nothing`, async () => {
      const client = new RecordingClient(checkoutResponse);
      const result = await checkoutShoppingCartTool(
        "c1", items, [{ type: "Custom", metadata: { amount: 1020, id } }], true, undefined, false, 1, client
      );
      expect(result.success).toBe(false);
      expect(result.message).toContain("getCustomPaymentMethods");
      expect(client.bodies).toHaveLength(0);
    });
  }

  it("does not send an Id for other payment types", async () => {
    const client = new RecordingClient(checkoutResponse);
    await checkoutShoppingCartTool(
      "c1", items, [{ type: "Cash", metadata: { amount: 1020, id: 13 } }], true, undefined, false, 1, client
    );
    expect(client.bodies[0].data.Payments).toEqual([{ Type: "Cash", Metadata: { Amount: 1020 } }]);
  });
});

// ---------------------------------------------------------------------------
// Issue #31 — checkoutShoppingCartTool dry run (`test`)
// ---------------------------------------------------------------------------

describe("checkoutShoppingCartTool — dry run (test)", () => {
  const items = [{ item: { type: "Service" as const, metadata: { id: 1395 } }, quantity: 1 }];
  const pay = (...amounts: number[]) => amounts.map((amount) => ({ type: "Cash" as const, metadata: { amount } }));
  const dryRun = (client: RecordingClient, payments = pay(98.25), cartItems: any = items, cache?: SimpleCache) =>
    checkoutShoppingCartTool("c1", cartItems, payments, true, undefined, false, 1, client, cache, true);

  it("sends Test: true", async () => {
    const client = new RecordingClient(checkoutResponse);
    await dryRun(client);
    expect(client.bodies[0].data.Test).toBe(true);
  });

  it("never sends Test when test is omitted or false", async () => {
    const omitted = new RecordingClient(checkoutResponse);
    const off = new RecordingClient(checkoutResponse);
    await checkoutShoppingCartTool("c1", items, pay(98.25), true, undefined, false, 1, omitted);
    await checkoutShoppingCartTool("c1", items, pay(98.25), true, undefined, false, 1, off, undefined, false);
    expect("Test" in omitted.bodies[0].data).toBe(false);
    expect("Test" in off.bodies[0].data).toBe(false);
  });

  it("a non-test result carries no dryRun flag and the committed message", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await checkoutShoppingCartTool("c1", items, pay(1), true, undefined, false, 1, client);
    expect(result.success).toBe(true);
    expect("dryRun" in result).toBe(false);
    expect(result.message).toBe("Checkout completed successfully");
  });

  it("matching payments: success, dryRun, the four totals and lines, and no SaleId anywhere", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await dryRun(client, pay(50, 48.25));
    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.shoppingCart).toMatchObject({ subTotal: 100, discountTotal: 10, taxTotal: 8.25, grandTotal: 98.25 });
    expect(result.shoppingCart!.items).toHaveLength(1);
    expect(result.message).toContain("Nothing was charged");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("555");
    expect(serialized.toLowerCase()).not.toContain("saleid");
  });

  it("compares in whole cents, so float sums do not cause a false mismatch", async () => {
    const response = { ...checkoutResponse, ShoppingCart: { ...checkoutResponse.ShoppingCart, GrandTotal: 0.3 } };
    const result = await dryRun(new RecordingClient(response), pay(0.1, 0.2));
    expect(result.success).toBe(true);
  });

  it("mismatched payments: success false with both figures", async () => {
    const result = await dryRun(new RecordingClient(checkoutResponse), pay(107));
    expect(result.success).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(result.message).toContain("107");
    expect(result.message).toContain("98.25");
  });

  it("fails when the dry run returns no GrandTotal", async () => {
    const result = await dryRun(new RecordingClient({ ShoppingCart: undefined }));
    expect(result.success).toBe(false);
    expect(result.message).toContain("GrandTotal");
  });

  it("refuses another client's appointment before any request", async () => {
    const client = new OwnershipClient(checkoutResponse, [OWNED, FOREIGN]);
    const result = await dryRun(client, pay(98.25), apptItem([8888]), client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("8888: not found for this client");
    expect(client.bodies).toEqual([]);
  });

  it("refuses a Custom payment without a valid id before any request", async () => {
    const client = new RecordingClient(checkoutResponse);
    const result = await dryRun(client, [{ type: "Custom", metadata: { amount: 98.25 } }] as any);
    expect(result.success).toBe(false);
    expect(result.message).toContain("getCustomPaymentMethods");
    expect(client.bodies).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Issue #32 — item metadata keys and discountAmount
// ---------------------------------------------------------------------------

describe("checkoutShoppingCartTool — item metadata and discountAmount (#32)", () => {
  const payments = [{ type: "Comp" as const, metadata: { amount: 90 } }];
  const service = (extra: Record<string, unknown> = {}) => [
    { item: { type: "Service" as const, metadata: { id: 1395 } }, quantity: 1, ...extra } as any,
  ];
  const run = (client: RecordingClient, items: any[]) =>
    checkoutShoppingCartTool("c1", items, payments, true, undefined, false, 1, client);

  it("drops an unknown metadata key such as price: there is no price override", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(client, [
      { item: { type: "Service", metadata: { id: 1395, price: 250, name: "x" } }, quantity: 1 },
    ]);
    expect(client.bodies[0].data.Items[0].Item).toEqual({ Type: "Service", Metadata: { Id: 1395 } });
  });

  it("sends only Amount for a Tip", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(client, [{ item: { type: "Tip", metadata: { amount: 5, id: 9, price: 1 } }, quantity: 1 }]);
    expect(client.bodies[0].data.Items[0].Item).toEqual({ Type: "Tip", Metadata: { Amount: 5 } });
  });

  it("sends no Item for an item type it does not know, rather than guessing one", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(client, [{ item: { type: "Voucher" as never, metadata: { id: 9 } }, quantity: 1 }]);
    expect(Object.keys(client.bodies[0].data.Items[0])).not.toContain("Item");
  });

  it("sends discountAmount as DiscountAmount on that cart item", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(client, service({ discountAmount: 10 }));
    expect(client.bodies[0].data.Items[0].DiscountAmount).toBe(10);
  });

  it("sends no DiscountAmount key when discountAmount is omitted", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(client, service());
    expect(Object.keys(client.bodies[0].data.Items[0])).not.toContain("DiscountAmount");
  });

  for (const bad of [-1, "10", Number.NaN, null]) {
    it(`refuses discountAmount ${typeof bad === "string" ? JSON.stringify(bad) : String(bad)} before any request`, async () => {
      const client = new RecordingClient(checkoutResponse);
      const result = await run(client, service({ discountAmount: bad }));
      expect(result.success).toBe(false);
      expect(result.message).toContain("discountAmount");
      expect(client.bodies).toHaveLength(0);
    });
  }

  it("sends appointmentBookingRequests as AppointmentBookingRequests", async () => {
    const client = new RecordingClient(checkoutResponse);
    await run(
      client,
      service({
        appointmentBookingRequests: [
          { staffId: 7, locationId: 1, sessionTypeId: 3, startDateTime: "2026-12-01T10:00:00", notes: "n" },
        ],
      })
    );
    expect(client.bodies[0].data.Items[0].AppointmentBookingRequests).toEqual([
      { StaffId: 7, LocationId: 1, SessionTypeId: 3, StartDateTime: "2026-12-01T10:00:00", Notes: "n" },
    ]);
  });
});
