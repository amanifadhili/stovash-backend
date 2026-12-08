import { IRequestContext } from '@electronic-shop/types';

export class GetStockUnitsPayload {
  shopId?: string;
  productId?: string;
  categoryId?: string;
  brandId?: string;
  status?: string[];
  search?: string;
  limit?: number;
  /** Return per-status counts only, no units (cheap; for dashboards). */
  countsOnly?: boolean;
  /** false drops images stored inline as data: URLs (~20 KB each) from the units. Default true. */
  includeImages?: boolean;
}

export class GetStockUnitsQuery {
  constructor(
    public readonly payload: GetStockUnitsPayload,
    public readonly context?: IRequestContext
  ) {}
}
