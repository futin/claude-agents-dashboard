import type { PinLabel } from '../../lib/routines';

/** A pin's name, with its path in muted text beside it when another row of the same list has that name. */
export default function PinName({ pin }: { pin: PinLabel }) {
  return <>{pin.name}{pin.where !== null && <> <span className="rtn-muted rtn-pwhere">{pin.where}</span></>}</>;
}
