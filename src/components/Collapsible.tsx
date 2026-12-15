import { memo, useId, useState, type ReactNode } from 'react';

interface CollapsibleProps {
  title: string;
  defaultOpen?: boolean;
  // Optional stable id for the heading, so nearby groups (e.g. a radiogroup)
  // can keep pointing at their section label.
  headingId?: string;
  children: ReactNode;
}

// TUI disclosure marker: the bracket pair is the state, the accessible name
// still comes from the heading text (never from generated content).
function GroupSign({ open }: { open: boolean }) {
  return (
    <span className="group-sign" aria-hidden="true">
      {open ? '[-]' : '[+]'}
    </span>
  );
}

// Progressive-disclosure group for the options sidebar: the heading itself is
// the toggle (a button inside the h3 keeps the heading role and its name in
// the a11y tree). The body carries the `hidden` attribute when collapsed so
// its controls leave the tab order and the accessibility tree with it.
function Collapsible({ title, defaultOpen = true, headingId, children }: CollapsibleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = `${useId()}body`;

  return (
    <section className="group" data-open={open ? 'true' : 'false'}>
      <h3 id={headingId} className="group-heading">
        <button
          type="button"
          className="group-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((value) => !value)}
        >
          <GroupSign open={open} />
          <span className="group-toggle-label">{title}</span>
        </button>
      </h3>
      <div id={bodyId} className="group-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}

export default memo(Collapsible);
