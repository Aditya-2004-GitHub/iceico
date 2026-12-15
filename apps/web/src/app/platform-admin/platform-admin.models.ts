export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'DELETED';
export type MembershipStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED';
export type UserAccountStatus = 'ACTIVE' | 'PENDING_VERIFICATION' | 'SUSPENDED' | 'DELETED';
export type WabaConnectionStatus = 'PENDING' | 'CONNECTED' | 'ACTION_REQUIRED' | 'DISCONNECTED';

export interface TenantOwnerSummary {
  membershipId: string;
  userId: string;
  name: string;
  email: string;
  accountStatus: UserAccountStatus;
  membershipStatus: MembershipStatus;
  userCreatedAt: string;
  membershipCreatedAt: string;
}

export interface WhatsappConnectionSummary {
  status: WabaConnectionStatus;
  displayName: string;
  metaWabaId: string;
  phoneNumbersCount: number;
  primaryPhoneNumber: string | null;
}

export interface AddTenantOwnerRequest {
  name: string;
  email: string;
  mobileNumber?: string;
  accountStatus: 'ACTIVE' | 'PENDING_VERIFICATION';
  reason: string;
}

export interface AddTenantOwnerResponse {
  owner: TenantOwnerSummary;
  existingUserReused: boolean;
  passwordSetupRequired: boolean;
}

export interface TransferOwnershipRequest {
  fromMembershipId: string;
  toUserEmail: string;
  previousOwnerAction: 'DEMOTE_TO_AGENT' | 'REMOVE';
  reason: string;
}

export interface TransferOwnershipResponse {
  previousOwnerUserId: string;
  previousOwnerAction: 'DEMOTE_TO_AGENT' | 'REMOVE';
  newOwner: TenantOwnerSummary;
}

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

export interface TenantMemberPreview {
  id: string;
  name: string;
  email: string;
  roleName: string;
  status: MembershipStatus;
}

export interface PlatformTenantSummary {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  timezone: string;
  plan: { id: string; code: string; name: string } | null;
  membershipCount: number;
  members?: TenantMemberPreview[];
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
    members?: TenantMemberPreview[];
    createdAt: string;
    updatedAt: string;
  }>;
}

export interface PlatformTenantDetail extends PlatformTenantSummary {
  deletedAt: string | null;
  owners?: TenantOwnerSummary[];
  whatsappConnection?: WhatsappConnectionSummary | null;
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

export interface CreateBusinessWorkspaceRequest {
  businessName: string;
  slug: string;
  planCode: 'starter' | 'growth';
  timezone: string;
  ownerName: string;
  ownerEmail: string;
  reason: string;
}

export interface CreateBusinessWorkspaceResponse {
  tenant: PlatformTenantSummary;
  owner: TenantOwnerSummary;
  existingUserReused: boolean;
  passwordSetupRequired: boolean;
}

export interface ListMembershipsQuery {
  page?: number;
  pageSize?: number;
  status?: MembershipStatus | '';
}
