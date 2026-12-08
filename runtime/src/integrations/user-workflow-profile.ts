import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isWithin } from '../path-containment.js';

const stages = z.enum([
  'design',
  'plan-preparation',
  'plan-review',
  'goal-preparation',
  'goal-pursuit',
  'goal-paused',
]);
const event = z.enum(['design.finished', 'plan.presented']);
const repository = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
  .refine((value) => !/\/\.{1,2}$/.test(value))
  .transform((value) => value.toLowerCase());
const branch = z
  .string()
  .max(240)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (value) =>
      !value.includes('..') &&
      !value.endsWith('.') &&
      value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock')),
  );
const destination = {
  event,
  repository,
  targetBranch: branch,
};
const subscription = z.strictObject({ ...destination, branch: branch.optional() });
const standingGrant = z.strictObject({
  ...destination,
  branch,
  visibility: z.enum(['private', 'public']),
});
const profileSchema = z.strictObject({
  version: z.literal(1),
  guidance: z
    .array(z.strictObject({ stage: stages, file: z.string().min(1).max(240) }))
    .max(12)
    .default([]),
  subscriptions: z.array(subscription).max(40).default([]),
  standingGrants: z.array(standingGrant).max(40).default([]),
});

export type UserWorkflowStage = z.infer<typeof stages>;
export type UserWorkflowEvent = z.infer<typeof event>;
export type UserWorkflowSubscription = z.infer<typeof subscription>;
export type UserWorkflowGrant = z.infer<typeof standingGrant>;
export type UserWorkflowGuidance = { stage: UserWorkflowStage; path: string; markdown: string };
export interface UserWorkflowProfile {
  guidance: UserWorkflowGuidance[];
  subscriptions: UserWorkflowSubscription[];
  standingGrants: UserWorkflowGrant[];
}

function profileFile(root: string, file: string): { path: string; content: string } {
  const resolved = path.resolve(root, file);
  if (
    path.isAbsolute(file) ||
    !isWithin(root, resolved) ||
    realpathSync(resolved) !== resolved ||
    !lstatSync(resolved).isFile()
  )
    throw new Error('User workflow resources must be regular files inside the profile directory.');
  if (lstatSync(resolved).size > 64 * 1024)
    throw new Error('A User workflow resource exceeds 64 KiB.');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(resolved));
  if (content.includes('\0')) throw new Error('A User workflow resource contains invalid text.');
  return { path: resolved, content };
}

function matches(
  selection: UserWorkflowSubscription,
  target: Required<UserWorkflowSubscription>,
): boolean {
  return (
    selection.event === target.event &&
    selection.repository === target.repository &&
    selection.targetBranch === target.targetBranch &&
    (selection.branch === undefined || selection.branch === target.branch)
  );
}

export function subscribedToWorkflowEvent(
  profile: UserWorkflowProfile,
  target: Required<UserWorkflowSubscription>,
): boolean {
  return profile.subscriptions.some((selection) => matches(selection, target));
}

export function hasStandingWorkflowGrant(
  profile: UserWorkflowProfile,
  target: UserWorkflowGrant,
): boolean {
  return profile.standingGrants.some(
    (grant) => grant.visibility === target.visibility && matches(grant, target),
  );
}

/** Load the opted-in User profile once from the resolved AppRC guidance root. */
export function loadUserWorkflowProfile(
  guidanceDirectory?: string,
): UserWorkflowProfile | undefined {
  if (!guidanceDirectory) return;
  if (!path.isAbsolute(guidanceDirectory))
    throw new Error('The User workflow profile requires an absolute AppRC guidance directory.');
  const directory = path.join(guidanceDirectory, 'workflows');
  if (!lstatSync(path.join(directory, 'profile.json'), { throwIfNoEntry: false })) return;
  const root = realpathSync(directory);
  if (root !== path.join(realpathSync(guidanceDirectory), 'workflows'))
    throw new Error('The User workflow profile directory must not redirect to another location.');
  const profile = profileSchema.parse(JSON.parse(profileFile(root, 'profile.json').content));
  const guidance = profile.guidance.map(({ stage, file }) => {
    const resource = profileFile(root, file);
    if (!resource.content.trim() || !resource.path.endsWith('.md'))
      throw new Error('User workflow guidance must be nonempty Markdown.');
    return { stage, path: resource.path, markdown: resource.content };
  });
  if (
    new Set(guidance.map(({ stage, path }) => JSON.stringify([stage, path]))).size !==
    guidance.length
  )
    throw new Error('A User workflow profile repeats the same stage resource.');
  if (
    profile.standingGrants.some(
      (grant) => !profile.subscriptions.some((item) => matches(item, grant)),
    )
  )
    throw new Error('A standing workflow grant requires a matching event subscription.');
  return { guidance, subscriptions: profile.subscriptions, standingGrants: profile.standingGrants };
}
