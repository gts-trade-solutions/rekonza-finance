'use client';

// Zoho's "New Customer" page (components/contacts/contact-form.tsx). ?clone=<id>
// starts it from an existing customer, as "More → Clone" does: everything but
// the GSTIN, which is one registration's alone. ?from=proforma&ref=<key> is the
// proforma assistant's new customer: the GST number and treatment it was told
// (&gstin=, &treatment=), or the name typed in the chat (&name=), filled in, and
// the assistant told when it saves.

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { ContactForm } from '@/components/contacts/contact-form';
import { AsyncPage } from '@/components/shared/async-state';
import { contacts } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';

function CloneOf({ id }: { id: string }) {
  const state = useApi(() => contacts.get(id), [id]);
  return <AsyncPage state={state}>{(d) => <ContactForm side="customer" clone={d.contact} />}</AsyncPage>;
}

function NewCustomer() {
  const q = useSearchParams();
  const clone = q.get('clone');
  const ref = q.get('from') === 'proforma' ? q.get('ref') : null;
  const forProforma = ref && /^[\w-]{8,40}$/.test(ref)
    ? { ref, gstin: q.get('gstin')?.toUpperCase().trim() || null, treatment: q.get('treatment'), name: q.get('name')?.replace(/\s+/g, ' ').trim().slice(0, 200) || null }
    : null;
  return clone ? <CloneOf id={clone} /> : <ContactForm side="customer" forProforma={forProforma} />;
}

export default function NewCustomerPage() {
  return (
    <Suspense>
      <NewCustomer />
    </Suspense>
  );
}
