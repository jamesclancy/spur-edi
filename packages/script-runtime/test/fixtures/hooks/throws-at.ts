import { defineHook } from '@spur/mapping-sdk';

// AC8: an error thrown in a hook maps back to this file, line and column.
export default defineHook({
  kind: 'routeFilter',
  matches(doc) {
    const po = doc.value('BGM', '1004');
    if (po !== 'never') throw new Error('no route for this order');
    return true;
  },
});
