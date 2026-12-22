export {};
declare global {
  interface CueTwinLicenseStatus {
    state: 'preview' | 'beta' | 'required' | 'active' | 'offline' | 'error';
    message: string;
    canExport: boolean;
    tier: 'free' | 'creator';
    purchasesAvailable: boolean;
    entitlements: {
      maxExportShortEdge: number | null;
      maxExportLongEdge: number | null;
      instantVoiceCloning: boolean;
      professionalVoiceCloning: boolean;
    };
    keyHint?: string;
    plan?: string;
    offlineUntil?: string;
  }
}
