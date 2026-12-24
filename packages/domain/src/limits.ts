/**
 * The most items one document's side effects may commit (REQ-SCR-003, REQ-ENG-005, Q-271): one per
 * state key written, one per counter call and one per counter. It is DynamoDB's transaction limit,
 * not a tenant setting, so it is not part of `ScriptLimits`.
 */
export const MAX_SIDE_EFFECT_ITEMS = 100;
