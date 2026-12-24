import { buildSangforActions, sangforProjectGuidance } from './sangfor.js';

const PROFILE_BUILDERS = {
  sangfor: buildSangforActions
};

export function buildDomainProfileActions(profileId = 'generic', context = {}) {
  const builder = PROFILE_BUILDERS[String(profileId || '').toLowerCase()];
  return builder ? builder(context) : [];
}

const PROJECT_GUIDANCE = {
  sangfor: sangforProjectGuidance
};

/** Industry wording for the project step of the classification prompt. Undefined keeps the neutral default. */
export function projectGuidance(profileId = 'generic') {
  return PROJECT_GUIDANCE[String(profileId || '').toLowerCase()];
}

export function supportedDomainProfiles() {
  return ['generic', ...Object.keys(PROFILE_BUILDERS)];
}
