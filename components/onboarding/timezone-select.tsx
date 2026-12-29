"use client";

import { useMemo, useSyncExternalStore, type AriaAttributes } from "react";
import { isValidTimezone, timezoneOptions } from "../../lib/time/timezones.ts";

export type TimezoneSelectProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  name?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
};

const subscribe = () => () => {};
const browserSnapshot = () => true;
const serverSnapshot = () => false;

/** The caller owns the label, draft and eventual form submission. */
export function TimezoneSelect({ id, value, onChange, disabled, required, className, name, "aria-invalid": invalid, "aria-describedby": describedBy }: TimezoneSelectProps) {
  // Server and browser ICU releases may contain different supported zone lists.
  // Hydrate the same common choices first, then enhance without changing value.
  const browserReady = useSyncExternalStore(subscribe, browserSnapshot, serverSnapshot);
  const selected = isValidTimezone(value) ? value : "";
  const options = useMemo(() => timezoneOptions(selected, browserReady), [selected, browserReady]);
  return <select id={id} value={selected} onChange={event => onChange(event.currentTarget.value)} disabled={disabled} required={required} className={className} name={name} aria-invalid={invalid} aria-describedby={describedBy} data-timezone-select>
    <option value="">Choose your timezone</option>
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>;
}
