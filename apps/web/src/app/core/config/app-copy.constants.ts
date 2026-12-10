/**
 * Centralized customer-facing wording in simple, natural Indian English.
 * Internal API keys, route paths, and database enums remain unchanged.
 */
export const APP_COPY = {
  terms: {
    workspace: 'Business Workspace',
    workspaces: 'Business Workspaces',
    manageBusinesses: 'Manage Businesses',
    businessDetails: 'Business Details',
    businessOwner: 'Business Owner',
    customerList: 'Customer List',
    reports: 'Reports',
    summary: 'Summary',
    settings: 'Settings',
    sync: 'Sync',
    start: 'Start',
    turnOff: 'Turn Off',
    turnOn: 'Turn On',
    tryAgain: 'Try Again',
  },
  nav: {
    dashboard: 'Dashboard',
    sharedInbox: 'Shared Inbox',
    contacts: 'Contacts',
    groups: 'Groups',
    messages: 'Messages',
    campaigns: 'Campaigns',
    templates: 'Templates',
    whatsappSetup: 'WhatsApp Setup',
    platformAdmin: 'Platform Admin',
    overview: 'Summary',
    businesses: 'Businesses',
  },
  status: {
    ACTIVE: 'Active',
    SUSPENDED: 'Turned Off',
    DELETED: 'Deleted',
    PENDING: 'Waiting',
    PENDING_VERIFICATION: 'Waiting for Verification',
    INVITED: 'Invited',
    CONNECTED: 'Connected',
    ACTION_REQUIRED: 'Action Needed',
    DISCONNECTED: 'Not Connected',
    FAILED: 'Not Successful',
    QUEUED: 'In Queue',
    PROCESSING: 'Sending',
    SENT: 'Sent',
    DELIVERED: 'Delivered',
    READ: 'Read',
    APPROVED: 'Approved',
    REJECTED: 'Rejected',
    DRAFT: 'Draft',
    UNKNOWN: 'Not Confirmed',
    OPTED_IN: 'Allowed',
    OPTED_OUT: 'Unsubscribed',
  } as Record<string, string>,
  messages: {
    loginRequired: 'Please log in to continue.',
    noPermission: 'You do not have permission to do this. Please contact your administrator.',
    validationFailed: 'Please check the details entered.',
    genericError: 'Something went wrong. Please try again.',
    removeOwnerConfirm:
      'Are you sure you want to remove this owner from this business workspace? Their access will be removed, but business data will remain safe.',
    whatsappConnectHelp:
      'Connect your WhatsApp Business Account to start sending and receiving messages.',
    noEligibleRecipients:
      'No customers are available for this campaign. Please check your contact list and message permissions.',
    campaignStarted: 'Your campaign has been started.',
  },
} as const;

export function formatStatusLabel(status: string | null | undefined): string {
  if (!status) {
    return 'Unknown';
  }
  return APP_COPY.status[status] ?? status;
}

/**
 * Maps common technical backend error strings to simple Indian English
 * without altering API contracts.
 */
export function toSimpleUserError(
  rawMessage: unknown,
  fallback: string = APP_COPY.messages.genericError,
): string {
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return fallback;
  }
  const msg = rawMessage.trim();
  const lower = msg.toLowerCase();

  if (lower.includes('authentication is required') || lower === 'authentication required') {
    return APP_COPY.messages.loginRequired;
  }
  if (
    lower.includes('insufficient privileges') ||
    lower === 'unauthorized' ||
    lower.includes('platform administrator access required')
  ) {
    return APP_COPY.messages.noPermission;
  }
  if (lower === 'request validation failed' || lower === 'validation failed') {
    return APP_COPY.messages.validationFailed;
  }
  return msg;
}
