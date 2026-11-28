export interface WebEnvironment {
  production: boolean;
  apiBaseUrl: string;
}

export const environment: WebEnvironment = {
  production: true,
  apiBaseUrl: '/api/v1',
};
