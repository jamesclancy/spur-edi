import { defineHook } from '@spur/mapping-sdk';

// AC2: a route filter that sends only purchase orders whose BGM document number starts with PO-.
export default defineHook({
  kind: 'routeFilter',
  matches(doc) {
    return doc.value('BGM', '1004')?.startsWith('PO-') === true;
  },
});
