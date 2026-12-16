import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';

type ServicePriority = 'High' | 'Medium' | 'Low';

interface CatalogueService {
  id: number;
  name: string;
  price: number;
  onlinePrice?: number;
  taxIncludedAmount?: number;
  taxRate?: number;
  programId?: number;
  count?: number;
  expirationUnit?: string;
  expirationLength?: number;
  membershipId?: number;
  priority?: ServicePriority;
}

interface CataloguePackage {
  id: number;
  name: string;
  discountPercentage?: number;
  sellOnline?: boolean;
  classCount?: number;
  price?: number;
  services?: Array<{
    id: number;
    name: string;
    count?: number;
    price?: number;
    onlinePrice?: number;
  }>;
  products?: Array<{
    id: string;
    name: string;
    price?: number;
    onlinePrice?: number;
  }>;
}

interface CatalogueProduct {
  id: string;
  name: string;
  price: number;
  onlinePrice?: number;
  description?: string;
  longDescription?: string;
  categoryId?: number;
  subCategoryId?: number;
  color?: string;
  size?: string;
  taxIncludedAmount?: number;
  taxRate?: number;
}

export async function getServicesTool(
  programIds?: number[],
  sessionTypeIds?: number[],
  locationId?: number,
  classId?: number,
  hideRelatedPrograms: boolean = false,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  services: CatalogueService[];
  totalServices: number;
}> {
  const { items: servicesRaw, totalResults } = await fetchAllPages<any>(
    client,
    '/sale/services',
    {
      ProgramIds: programIds,
      SessionTypeIds: sessionTypeIds,
      LocationId: locationId,
      ClassId: classId,
      HideRelatedPrograms: hideRelatedPrograms,
    },
    'Services'
  );

  const services = servicesRaw.map((service: any): CatalogueService => ({
    id: Number(service.Id ?? service.id),
    name: service.Name,
    price: Number(service.Price ?? 0),
    onlinePrice: service.OnlinePrice != null ? Number(service.OnlinePrice) : undefined,
    taxIncludedAmount: service.TaxIncluded != null ? Number(service.TaxIncluded) : undefined,
    taxRate: service.TaxRate != null ? Number(service.TaxRate) : undefined,
    programId: service.ProgramId != null ? Number(service.ProgramId) : undefined,
    count: service.Count != null ? Number(service.Count) : undefined,
    expirationUnit: service.ExpirationUnit,
    expirationLength: service.ExpirationLength != null ? Number(service.ExpirationLength) : undefined,
    membershipId: service.MembershipId != null ? Number(service.MembershipId) : undefined,
    priority: service.Priority,
  }));

  return {
    services,
    totalServices: totalResults,
  };
}

function sumOverIncludedServices(services: any[], field: 'Count' | 'Price'): number | undefined {
  if (services.length === 0) return undefined;
  return services.reduce((sum: number, s: any) => sum + (s[field] != null ? Number(s[field]) : 0), 0);
}

export async function getPackagesTool(
  locationId?: number,
  packageIds?: number[],
  sellOnline?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  packages: CataloguePackage[];
  totalPackages: number;
}> {
  const { items: packageRows, totalResults } = await fetchAllPages<any>(
    client,
    '/sale/packages',
    {
      LocationId: locationId,
      PackageIds: packageIds,
      SellOnline: sellOnline,
    },
    'Packages'
  );

  const packages = packageRows.map((pkg: any): CataloguePackage => {
    const services = Array.isArray(pkg.Services) ? pkg.Services : [];
    const products = Array.isArray(pkg.Products) ? pkg.Products : [];

    return {
      id: pkg.Id,
      name: pkg.Name,
      discountPercentage: pkg.DiscountPercentage != null ? Number(pkg.DiscountPercentage) : undefined,
      sellOnline: pkg.SellOnline,
      classCount: sumOverIncludedServices(services, 'Count'),
      price: sumOverIncludedServices(services, 'Price'),
      services:
        services.length > 0
          ? services.map((s: any) => ({
              id: Number(s.Id ?? 0),
              name: s.Name,
              count: s.Count != null ? Number(s.Count) : undefined,
              price: s.Price != null ? Number(s.Price) : undefined,
              onlinePrice: s.OnlinePrice != null ? Number(s.OnlinePrice) : undefined,
            }))
          : undefined,
      products:
        products.length > 0
          ? products.map((p: any) => ({
              id: p.Id,
              name: p.Name,
              price: p.Price != null ? Number(p.Price) : undefined,
              onlinePrice: p.OnlinePrice != null ? Number(p.OnlinePrice) : undefined,
            }))
          : undefined,
    };
  });

  return {
    packages,
    totalPackages: totalResults || packages.length,
  };
}

export async function getProductsTool(
  productIds?: number[],
  searchText?: string,
  categoryIds?: number[],
  subCategoryIds?: number[],
  sellOnline?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  products: CatalogueProduct[];
  totalProducts: number;
}> {
  const { items: productRows, totalResults } = await fetchAllPages<any>(
    client,
    '/sale/products',
    {
      ProductIds: productIds,
      SearchText: searchText,
      CategoryIds: categoryIds,
      SubCategoryIds: subCategoryIds,
      SellOnline: sellOnline,
    },
    'Products'
  );

  const products = productRows.map((product: any): CatalogueProduct => ({
    id: product.Id,
    name: product.Name,
    price: product.Price,
    onlinePrice: product.OnlinePrice,
    description: product.ShortDescription,
    longDescription: product.LongDescription,
    categoryId: product.CategoryId != null ? Number(product.CategoryId) : undefined,
    subCategoryId: product.SubCategoryId != null ? Number(product.SubCategoryId) : undefined,
    color: product.Color?.Name,
    size: product.Size?.Name,
    taxIncludedAmount: product.TaxIncluded != null ? Number(product.TaxIncluded) : undefined,
    taxRate: product.TaxRate != null ? Number(product.TaxRate) : undefined,
  }));

  return {
    products,
    totalProducts: totalResults || products.length,
  };
}
