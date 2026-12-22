import { create } from 'zustand';
import type { ExportJob } from '../types';

export interface ProjectTransferNotice extends ExportJob {
  id: string;
  direction: 'export' | 'import';
  cancel: () => void;
}

// Shared by every top-right tray, including Studio and project tab switches.
export const useProjectTransfer = create<{
  jobs: ProjectTransferNotice[];
  addJob: (job: ProjectTransferNotice) => void;
  updateJob: (id: string, patch: Partial<ProjectTransferNotice>) => void;
  removeJob: (id: string) => void;
}>((set) => ({
  jobs: [],
  addJob: (job) => set((state) => ({ jobs: [job, ...state.jobs] })),
  updateJob: (id, patch) => set((state) => ({ jobs: state.jobs.map(job => job.id === id ? { ...job, ...patch, id } : job) })),
  removeJob: (id) => set((state) => ({ jobs: state.jobs.filter(job => job.id !== id) })),
}));
