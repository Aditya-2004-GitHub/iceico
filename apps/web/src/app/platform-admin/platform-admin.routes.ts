import { Routes } from '@angular/router';

export const PLATFORM_ADMIN_ROUTES: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('./components/platform-admin-overview.component').then(
        (m) => m.PlatformAdminOverviewComponent,
      ),
  },
  {
    path: 'tenants',
    loadComponent: () =>
      import('./components/tenants-list.component').then((m) => m.TenantsListComponent),
  },
  {
    path: 'tenants/:tenantId',
    loadComponent: () =>
      import('./components/tenant-detail.component').then((m) => m.TenantDetailComponent),
  },
  {
    path: 'tenants/:tenantId/memberships',
    loadComponent: () =>
      import('./components/tenant-memberships.component').then((m) => m.TenantMembershipsComponent),
  },
];
