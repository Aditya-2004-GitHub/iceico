export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'DELETED';
export type MembershipStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED';

export interface PaginationMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface PaginatedResponse<T> {
  items: T[];
  pagination: PaginationMeta;
}

export interface PlatformTenantSummary {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  timezone: string;
  plan: { id: string; code: string; name: string } | null;
  membershipCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformAdminOverview {
  metrics: {
    totalTenants: number;
    activeTenants: number;
    suspendedTenants: number;
    totalUsers: number;
  };
  recentTenants: Array<{
    id: string;
    name: string;
    slug: string;
    status: TenantStatus;
    timezone: string;
    plan: { id: string; code: string; name: string } | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

export interface PlatformTenantDetail extends PlatformTenantSummary {
  deletedAt: string | null;
  membershipStats: {
    total: number;
    active: number;
    suspended: number;
    invited: number;
  };
  subscription: {
    id: string;
    status: string;
    provider: string;
    periodStart: string;
    periodEnd: string;
    plan: {
      code: string;
      name: string;
      priceCents: number;
      currency: string;
    };
  } | null;
  usageSummary: Array<{
    metric: string;
    quantity: number;
    periodStart: string;
  }>;
}

export interface PlatformTenantMembership {
  id: string;
  tenantId: string;
  status: MembershipStatus;
  createdAt: string;
  updatedAt: string;
  user: {
    id: string;
    email: string;
    name: string;
    status: string;
    isPlatformAdmin: boolean;
  };
  role: {
    id: string;
    name: string;
    isSystem: boolean;
  };
}

export interface ListTenantsQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: TenantStatus | '';
  sortBy?: 'createdAt' | 'updatedAt' | 'name' | 'status';
  sortOrder?: 'asc' | 'desc';
}

export interface ListMembershipsQuery {
  page?: number;
  pageSize?: number;
  status?: MembershipStatus | '';
}
