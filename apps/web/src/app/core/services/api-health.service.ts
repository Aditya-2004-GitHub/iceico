import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import type { ApiSuccessResponse, HealthPayload } from '@whatsapp-saas/shared-types';
import { APP_RUNTIME_CONFIG } from '../config/app-config.token';

@Injectable({ providedIn: 'root' })
export class ApiHealthService {
  private readonly http = inject(HttpClient);
  private readonly config = inject(APP_RUNTIME_CONFIG);

  getHealth(): Observable<ApiSuccessResponse<HealthPayload>> {
    return this.http.get<ApiSuccessResponse<HealthPayload>>(`${this.config.apiBaseUrl}/health`);
  }
}
