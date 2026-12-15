import { Routes } from '@angular/router';
import { MainLayoutComponent } from './layout/main-layout/main-layout.component';
import { authGuard } from './core/guards/auth.guard';
import { permissionGuard } from './core/guards/permission.guard';
import { platformAdminGuard } from './core/guards/platform-admin.guard';

export const routes: Routes = [
  {
    path: 'login',
    loadComponent: () => import('./features/auth/login.component').then((m) => m.LoginComponent),
  },
  {
    path: 'reset-password',
    loadComponent: () =>
      import('./features/auth/reset-password.component').then((m) => m.ResetPasswordComponent),
  },
  {
    path: 'accept-invitation',
    loadComponent: () =>
      import('./features/team/accept-invitation.component').then(
        (m) => m.AcceptInvitationComponent,
      ),
  },
  {
    path: '',
    component: MainLayoutComponent,
    canActivate: [authGuard],
    children: [
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'dashboard',
      },
      {
        path: 'dashboard',
        canActivate: [permissionGuard('campaigns:read', 'contacts:browse', 'tenants:manage')],
        loadComponent: () =>
          import('./features/dashboard/dashboard.component').then((m) => m.DashboardComponent),
      },
      {
        path: 'inbox',
        canActivate: [permissionGuard('inbox:read_assigned', 'inbox:read_all')],
        loadComponent: () =>
          import('./features/inbox/inbox.component').then((m) => m.InboxComponent),
      },
      {
        path: 'contacts',
        canActivate: [permissionGuard('contacts:browse')],
        loadComponent: () =>
          import('./features/contacts/contacts-list.component').then(
            (m) => m.ContactsListComponent,
          ),
      },
      {
        path: 'contacts/new',
        canActivate: [permissionGuard('contacts:write')],
        loadComponent: () =>
          import('./features/contacts/contact-form.component').then((m) => m.ContactFormComponent),
      },
      {
        path: 'contacts/import',
        canActivate: [permissionGuard('contacts:write')],
        loadComponent: () =>
          import('./features/contacts/contact-import.component').then(
            (m) => m.ContactImportComponent,
          ),
      },
      {
        path: 'contacts/:contactId',
        canActivate: [permissionGuard('contacts:browse', 'inbox:read_assigned')],
        loadComponent: () =>
          import('./features/contacts/contact-detail.component').then(
            (m) => m.ContactDetailComponent,
          ),
      },
      {
        path: 'contacts/:contactId/edit',
        canActivate: [permissionGuard('contacts:write')],
        loadComponent: () =>
          import('./features/contacts/contact-form.component').then((m) => m.ContactFormComponent),
      },
      {
        path: 'groups',
        canActivate: [permissionGuard('contacts:browse')],
        loadComponent: () =>
          import('./features/groups/groups-list.component').then((m) => m.GroupsListComponent),
      },
      {
        path: 'groups/:groupId',
        canActivate: [permissionGuard('contacts:browse')],
        loadComponent: () =>
          import('./features/groups/group-detail.component').then((m) => m.GroupDetailComponent),
      },
      {
        path: 'templates',
        canActivate: [permissionGuard('templates:read')],
        loadComponent: () =>
          import('./features/templates/templates-list.component').then(
            (m) => m.TemplatesListComponent,
          ),
      },
      {
        path: 'messages',
        canActivate: [permissionGuard('inbox:read_all', 'contacts:browse')],
        loadComponent: () =>
          import('./features/messages/messages-list.component').then(
            (m) => m.MessagesListComponent,
          ),
      },
      {
        path: 'messages/compose',
        canActivate: [permissionGuard('inbox:read_all', 'contacts:browse')],
        loadComponent: () =>
          import('./features/messages/message-compose.component').then(
            (m) => m.MessageComposeComponent,
          ),
      },
      {
        path: 'messages/:messageId',
        canActivate: [permissionGuard('inbox:read_all', 'contacts:browse')],
        loadComponent: () =>
          import('./features/messages/message-detail.component').then(
            (m) => m.MessageDetailComponent,
          ),
      },
      {
        path: 'campaigns',
        canActivate: [permissionGuard('campaigns:read')],
        loadComponent: () =>
          import('./features/campaigns/campaigns-list.component').then(
            (m) => m.CampaignsListComponent,
          ),
      },
      {
        path: 'campaigns/new',
        canActivate: [permissionGuard('campaigns:write')],
        loadComponent: () =>
          import('./features/campaigns/campaign-wizard.component').then(
            (m) => m.CampaignWizardComponent,
          ),
      },
      {
        path: 'campaigns/:campaignId/edit',
        canActivate: [permissionGuard('campaigns:write')],
        loadComponent: () =>
          import('./features/campaigns/campaign-wizard.component').then(
            (m) => m.CampaignWizardComponent,
          ),
      },
      {
        path: 'campaigns/:campaignId',
        canActivate: [permissionGuard('campaigns:read')],
        loadComponent: () =>
          import('./features/campaigns/campaign-detail.component').then(
            (m) => m.CampaignDetailComponent,
          ),
      },
      {
        path: 'meta-setup',
        canActivate: [permissionGuard('tenants:manage', 'whatsapp:manage')],
        loadComponent: () =>
          import('./features/meta-setup/meta-setup.component').then((m) => m.MetaSetupComponent),
      },
      {
        path: 'settings/team',
        canActivate: [permissionGuard('team:read')],
        loadComponent: () =>
          import('./features/team/team-management.component').then(
            (m) => m.TeamManagementComponent,
          ),
      },
      {
        path: 'platform-admin',
        canActivate: [platformAdminGuard],
        loadChildren: () =>
          import('./platform-admin/platform-admin.routes').then((m) => m.PLATFORM_ADMIN_ROUTES),
      },
    ],
  },
  {
    path: 'error',
    loadComponent: () =>
      import('./shared/components/error-page/error-page.component').then(
        (m) => m.ErrorPageComponent,
      ),
  },
  {
    path: '**',
    loadComponent: () =>
      import('./shared/components/not-found/not-found.component').then((m) => m.NotFoundComponent),
  },
];
