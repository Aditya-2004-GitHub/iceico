import { Routes } from '@angular/router';
import { MainLayoutComponent } from './layout/main-layout/main-layout.component';
import { authGuard } from './core/guards/auth.guard';
import { platformAdminGuard } from './core/guards/platform-admin.guard';

export const routes: Routes = [
  {
    path: 'login',
    loadComponent: () => import('./features/auth/login.component').then((m) => m.LoginComponent),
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
        loadComponent: () =>
          import('./features/dashboard/dashboard.component').then((m) => m.DashboardComponent),
      },
      {
        path: 'inbox',
        loadComponent: () =>
          import('./features/inbox/inbox.component').then((m) => m.InboxComponent),
      },
      {
        path: 'contacts',
        loadComponent: () =>
          import('./features/contacts/contacts-list.component').then(
            (m) => m.ContactsListComponent,
          ),
      },
      {
        path: 'contacts/new',
        loadComponent: () =>
          import('./features/contacts/contact-form.component').then((m) => m.ContactFormComponent),
      },
      {
        path: 'contacts/import',
        loadComponent: () =>
          import('./features/contacts/contact-import.component').then(
            (m) => m.ContactImportComponent,
          ),
      },
      {
        path: 'contacts/:contactId',
        loadComponent: () =>
          import('./features/contacts/contact-detail.component').then(
            (m) => m.ContactDetailComponent,
          ),
      },
      {
        path: 'contacts/:contactId/edit',
        loadComponent: () =>
          import('./features/contacts/contact-form.component').then((m) => m.ContactFormComponent),
      },
      {
        path: 'groups',
        loadComponent: () =>
          import('./features/groups/groups-list.component').then((m) => m.GroupsListComponent),
      },
      {
        path: 'groups/:groupId',
        loadComponent: () =>
          import('./features/groups/group-detail.component').then((m) => m.GroupDetailComponent),
      },
      {
        path: 'templates',
        loadComponent: () =>
          import('./features/templates/templates-list.component').then(
            (m) => m.TemplatesListComponent,
          ),
      },
      {
        path: 'messages',
        loadComponent: () =>
          import('./features/messages/messages-list.component').then(
            (m) => m.MessagesListComponent,
          ),
      },
      {
        path: 'messages/compose',
        loadComponent: () =>
          import('./features/messages/message-compose.component').then(
            (m) => m.MessageComposeComponent,
          ),
      },
      {
        path: 'messages/:messageId',
        loadComponent: () =>
          import('./features/messages/message-detail.component').then(
            (m) => m.MessageDetailComponent,
          ),
      },
      {
        path: 'campaigns',
        loadComponent: () =>
          import('./features/campaigns/campaigns-list.component').then(
            (m) => m.CampaignsListComponent,
          ),
      },
      {
        path: 'campaigns/new',
        loadComponent: () =>
          import('./features/campaigns/campaign-wizard.component').then(
            (m) => m.CampaignWizardComponent,
          ),
      },
      {
        path: 'campaigns/:campaignId/edit',
        loadComponent: () =>
          import('./features/campaigns/campaign-wizard.component').then(
            (m) => m.CampaignWizardComponent,
          ),
      },
      {
        path: 'campaigns/:campaignId',
        loadComponent: () =>
          import('./features/campaigns/campaign-detail.component').then(
            (m) => m.CampaignDetailComponent,
          ),
      },
      {
        path: 'meta-setup',
        loadComponent: () =>
          import('./features/meta-setup/meta-setup.component').then((m) => m.MetaSetupComponent),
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
