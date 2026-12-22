// AC4 (section 10, Q-014): a message type that is not generated keeps plain string paths and
// fields, even while other message types are registered.
import { defineMapping, type FieldOf, type PathOf } from '@spur/mapping-sdk';

export const anyPath: PathOf<'NOT_GENERATED'> = 'ANY/PATH[x=1]/AT/ALL';
export const anyField: FieldOf<'NOT_GENERATED'> = 'any-field';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'INVOIC_D96A' },
  to: { editype: 'json', messageType: 'some_other_json' },
  map(inn, ctx) {
    inn.one('ANY/PATH/AT/ALL')?.get('any-field');
    ctx.newDoc().add('whatever/you/like', { x: 1 });
  },
});
