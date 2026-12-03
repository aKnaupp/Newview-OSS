export {
  extractGuidePointerLocations,
  FileSideIntervals,
  LineIntervalSet,
} from './coverage/intervals.js';
export {
  isSignalRuleDismissible,
  resolveGuideRefForFingerprint,
  resolvePolicyFromRepo,
  resolveTargetPolicyForCheck,
  type ResolvedGuideRefForFingerprint,
  type ResolvedPolicySources,
  type TargetPolicyForCheckResult,
} from './coverage/policy.js';
export {
  runCheck,
  type CheckOptions,
  type CheckOutcome,
} from './coverage/check.js';
export { runMergeQueueCheck } from './coverage/mergeQueue.js';
