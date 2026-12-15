import type { BaseRelease } from "./types";

/** Existing complete templates are the initial baselines; extension contents are configured separately. */
export const baseReleases: readonly BaseRelease[] = [
  {
    id: 1,
    gameVersion: "7.1",
    templateVersion: "2.0",
    internalVersion: "1.0.3",
    packageIds: [],
  },
  {
    id: 2,
    gameVersion: "7.2",
    templateVersion: "2.1",
    internalVersion: "1.0.4",
    packageIds: [1],
  },
  {
    id: 3,
    gameVersion: "7.3",
    templateVersion: "2.2",
    internalVersion: "1.2.0",
    packageIds: [1],
  },
];

/** Existing workspaces without settings stay on the original 2.0 baseline. */
export const legacyBaseReleaseId = 1;
/** Only newly created workspaces follow the latest baseline. */
export const latestBaseReleaseId = Math.max(...baseReleases.map(release => release.id));
