/** Legacy project plan compatibility. Local builds have no plan restrictions. */

export type PlanTier = 'free' | 'pro';

export const PLAN_KEY = 'cuetwin_plan';

/** 1440p is 2K; 4K is paid. Free tops out at 1080p. */
export const PAID_RESOLUTIONS = ['1440p', '4K'] as const;

export const FREE_MAX_RESOLUTION = '1080p' as const;

export function readPlan(): PlanTier {
  try {
    const value = localStorage.getItem(PLAN_KEY);
    if (value === 'pro' || value === 'free') return value;
  } catch {
    // Private-mode storage must not break export.
  }
  return 'free';
}

export function writePlan(plan: PlanTier): void {
  try {
    localStorage.setItem(PLAN_KEY, plan);
  } catch {
    // Ignore quota / private-mode failures.
  }
}

export function canExportResolution(_plan: PlanTier, _resolution: string): boolean {
  return true;
}

export function canProfessionalClone(_plan: PlanTier): boolean {
  return true;
}

export function resolutionLabel(resolution: string, _plan: PlanTier): string {
  return resolution;
}
