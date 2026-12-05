# Phase 10.3 Implementation Report: Campaign Creation & Template Configuration UI

**Updated:** 2026-12-05

## 1. Architecture & UI Decisions

Phase 10.3 delivers the complete Angular 22 standalone frontend experience for campaign management, template configuration, audience preview, and immutable recipient snapshot inspection on top of the Phase 10.1 and 10.2 APIs:

- **Reuses existing infrastructure**: Built with Angular 22 standalone components, `@if`/`@for` control flow, Bootstrap 5 responsive layout, Font Awesome icons, CSS only (no SCSS), `credentialsCsrfInterceptor`, `apiErrorInterceptor`, `TemplatesApiService`, `GroupsApiService`, and `@whatsapp-saas/shared-types`.
- **Authoritative backend logic**: Consent eligibility, deduplication, and snapshot immutability remain strictly enforced by the backend; the UI never computes consent eligibility locally or overwrites frozen `snapshot` values with `liveContact`.
- **Strict Phase 10.3 scope**: No campaign dispatch, no scheduling workers, no Meta outbound sending, no pause/resume/dispatch controls, and no simulated delivery statistics.

## 2. Routes & Components Delivered

- **Routes (`apps/web/src/app/app.routes.ts`, protected by `authGuard`)**:
  - `/campaigns` — `CampaignsListComponent` (dashboard, search, status filter, cursor pagination, draft delete confirmation)
  - `/campaigns/new` — `CampaignWizardComponent` (5-step guided creation wizard)
  - `/campaigns/:campaignId/edit` — `CampaignWizardComponent` (draft editing)
  - `/campaigns/:campaignId` — `CampaignDetailComponent` (tabbed Overview, Audience, Recipients, Exclusions, Configuration)
- **Navigation (`apps/web/src/app/layout/sidebar/sidebar.component.ts`)**: Added `Campaigns` link (`/campaigns`).
- **Services & Helpers**:
  - `apps/web/src/app/features/campaigns/campaigns.service.ts` (`CampaignsApiService`, `extractCampaignApiError`)
  - `apps/web/src/app/features/campaigns/campaign-status-badge.ts` (`campaignStatusBadgeClass`, `materializationBadgeClass`, `exclusionReasonLabel`, `parseTemplatePreview`)

## 3. API Endpoints Reused

- `GET /api/v1/campaigns`, `POST /api/v1/campaigns`, `GET /api/v1/campaigns/:campaignId`, `PATCH /api/v1/campaigns/:campaignId`, `DELETE /api/v1/campaigns/:campaignId`
- `GET /api/v1/campaigns/:campaignId/stats`
- `POST /api/v1/campaigns/:campaignId/audience/preview`, `POST /api/v1/campaigns/:campaignId/audience/materialize`, `GET /api/v1/campaigns/:campaignId/audience`
- `GET /api/v1/campaigns/:campaignId/recipients`, `GET /api/v1/campaigns/:campaignId/exclusions`
- `GET /api/v1/templates`, `GET /api/v1/groups`

## 4. Screens & Workflows Implemented

1. **Campaign Dashboard (`/campaigns`)**: Search, status filtering (`ALL`, `DRAFT`, `SCHEDULED`, `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`), cursor pagination (`Load More Campaigns`), loading/empty/error+retry states, and draft delete confirmation (only for `DRAFT` + `NOT_STARTED`).
2. **Guided Campaign Wizard (`/campaigns/new`, `/campaigns/:campaignId/edit`)**:
   - Step 1: Basic Details (`name`, `description`, `campaignType`, `scheduledAt`)
   - Step 2: Template Configuration (language filter, template selector, approval status, HEADER/BODY/FOOTER preview from `template.components`, `{{N}}` variable detection & validation)
   - Step 3: Audience Selection (multi-select active groups, optional contact filters, `batchSize` 10–500)
   - Step 4: Audience Preview (backend preview counts, deduplication summary, exclusions by reason)
   - Step 5: Review (`Create as DRAFT` / `Update Draft` and `Save Draft & Materialize Audience` with duplicate-submit guard)
3. **Campaign Details (`/campaigns/:campaignId`)**:
   - **Overview**: Lifecycle & materialization status, recipient/exclusion counts, neutral Phase 10.4 notice, and public lifecycle actions (`DRAFT -> SCHEDULED`, `DRAFT/SCHEDULED -> CANCELLED`, `DELETE` for unmaterialized drafts).
   - **Audience**: Group selection, preview, materialization, and retry when `FAILED` or expired `IN_PROGRESS`.
   - **Recipients**: Cursor-paginated immutable `snapshot` fields (`displayName`, `phoneE164`, `consentStatusAtSnapshot`, `capturedAt`, `snapshotVersion`) distinguished from `liveContact`.
   - **Exclusions**: Cursor-paginated exclusions with reason filter.
   - **Configuration**: Stored campaign `config` JSON inspection.

## 5. Known Limitations

- The backend `POST /audience/preview` and `POST /audience/materialize` endpoints require at least one `groupId` (`min(1)`), so selecting "all contacts without a group" is not supported without a future backend change.
- Template media headers and interactive buttons are displayed as metadata notices rather than rich media previews, as binary media previews are not stored in `MessageTemplateDto.components`.
- Bulk campaign dispatch, scheduling workers, and delivery analytics are deferred to Phase 10.4.

## 6. Audit Findings & Remediation

| Finding         | Remediation Applied                                                                                                                                                                                                                                                                                  |
| :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1 (Medium)** | `toggleGroup`, `filterConsentStatus`, `filterSearch`, and `batchSize` changes in `CampaignWizardComponent` and `CampaignDetailComponent` immediately clear `previewResult.set(null)` so stale preview counts are never reused.                                                                       |
| **F2 (Medium)** | Added `formatUtcIsoToLocalDateTimeInput` and `parseLocalDateTimeInputToUtcIso` in `campaign-status-badge.ts` using local `getFullYear`/`getMonth`/`getDate`/`getHours`/`getMinutes` components so `scheduledAt` round-trips cleanly in non-UTC timezones (e.g. `Asia/Kolkata`) without offset drift. |
| **F3 (Medium)** | Replaced early-return `loading()` guards with RxJS `Subject` + `switchMap` + `catchError(() => EMPTY)` in `CampaignsListComponent` (`loadCampaigns`) and `CampaignDetailComponent` (`loadRecipients`, `loadExclusions`) so filter changes supersede in-flight requests and reset cursors cleanly.    |
| **F4 (Low)**    | Added `Refresh Status` button on `CampaignDetailComponent`'s Audience tab and updated Step 4's preview button label to `Save Draft & Preview Audience` when creating a new draft.                                                                                                                    |
| **F5 (Low)**    | Extended `apps/web/src/app/features/phase10-3.spec.ts` to 7 tests covering F1, F2, F3, edit-draft mode, materialization failure/retry, and expired-lease refresh.                                                                                                                                    |

## 7. Scope Confirmation

| Finding         | Remediation Applied                                                                                                                                                                                                                                                                                  |
| :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1 (Medium)** | `toggleGroup`, `filterConsentStatus`, `filterSearch`, and `batchSize` changes in `CampaignWizardComponent` and `CampaignDetailComponent` immediately clear `previewResult.set(null)` so stale preview counts are never reused.                                                                       |
| **F2 (Medium)** | Added `formatUtcIsoToLocalDateTimeInput` and `parseLocalDateTimeInputToUtcIso` in `campaign-status-badge.ts` using local `getFullYear`/`getMonth`/`getDate`/`getHours`/`getMinutes` components so `scheduledAt` round-trips cleanly in non-UTC timezones (e.g. `Asia/Kolkata`) without offset drift. |
| **F3 (Medium)** | Replaced early-return `loading()` guards with RxJS `Subject` + `switchMap` + `catchError(() => EMPTY)` in `CampaignsListComponent` (`loadCampaigns`) and `CampaignDetailComponent` (`loadRecipients`, `loadExclusions`) so filter changes supersede in-flight requests and reset cursors cleanly.    |
| **F4 (Low)**    | Added `Refresh Status` button on `CampaignDetailComponent`'s Audience tab and updated Step 4's preview button label to `Save Draft & Preview Audience` when creating a new draft.                                                                                                                    |
| **F5 (Low)**    | Extended `apps/web/src/app/features/phase10-3.spec.ts` to 7 tests covering F1, F2, F3, edit-draft mode, materialization failure/retry, and expired-lease refresh.                                                                                                                                    |

## 7. Scope Confirmation

No campaign dispatch, BullMQ campaign scheduling jobs, Meta outbound campaign sends, or new backend endpoints were added in Phase 10.3.
