import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface EmbeddedSignupConfig {
  configured: boolean;
  mode: 'development';
  appId: string | null;
  configId: string | null;
  graphApiVersion: string;
  embeddedSignupVersion: string;
  redirectUri: string | null;
  credentialEncryptionReady: boolean;
}

export interface ConnectedPhoneNumber {
  id: string;
  metaPhoneNumberId: string;
  displayPhoneNumber: string;
  qualityRating: string | null;
  status: string;
}

export interface ConnectedWaba {
  id: string;
  metaWabaId: string;
  displayName: string;
  status: string;
  tokenStatus: string;
  hasCredentialRef: boolean;
  phoneNumbers: ConnectedPhoneNumber[];
  createdAt: string;
}

export interface EmbeddedSignupCallbackPayload {
  state: string;
  event: 'FINISH' | 'CANCEL' | 'ERROR';
  code?: string;
  wabaId?: string;
  phoneNumberId?: string;
  businessId?: string;
  currentStep?: string;
  errorMessage?: string;
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class MetaSetupService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/meta`;

  getConfig(): Observable<EmbeddedSignupConfig> {
    return this.http
      .get<ApiSuccessEnvelope<EmbeddedSignupConfig>>(`${this.baseUrl}/embedded-signup/config`)
      .pipe(map((res) => res.data));
  }

  createSession(): Observable<{ state: string; expiresInSeconds: number }> {
    return this.http
      .post<ApiSuccessEnvelope<{ state: string; expiresInSeconds: number }>>(
        `${this.baseUrl}/embedded-signup/session`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  submitCallback(
    payload: EmbeddedSignupCallbackPayload,
  ): Observable<{ status: string; waba?: ConnectedWaba; message: string }> {
    return this.http
      .post<ApiSuccessEnvelope<{ status: string; waba?: ConnectedWaba; message: string }>>(
        `${this.baseUrl}/embedded-signup/callback`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  listAssets(): Observable<ConnectedWaba[]> {
    return this.http
      .get<ApiSuccessEnvelope<{ assets: ConnectedWaba[] }>>(`${this.baseUrl}/assets`)
      .pipe(map((res) => res.data.assets));
  }

  disconnectWaba(wabaId: string): Observable<{ disconnected: true; wabaId: string }> {
    return this.http
      .delete<ApiSuccessEnvelope<{ disconnected: true; wabaId: string }>>(
        `${this.baseUrl}/assets/${wabaId}`,
      )
      .pipe(map((res) => res.data));
  }
}
