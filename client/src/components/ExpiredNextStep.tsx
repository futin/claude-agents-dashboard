import { NextStepChoices } from './ComposerSuggestion';
import type { WrapUpNextStep } from '../../../shared/types';

const noPick = () => {};

/**
 * A desktop session's next-step box with no reply window to answer it through: readable, its choices off, and where to answer it instead. It never says a
 * window closed: with the user at the desk none ever opened, and the transcript does not say which it was. The drawer decides when it shows.
 */
export function ExpiredNextStep({ nextStep }: { nextStep: WrapUpNextStep }) {
  return (
    <div className="qpanel resume">
      <div className="qp-head">
        <span className="qp-badge">waiting in the app</span>
        <span className="qp-hint">no reply window is open, so answer this one in the desktop app</span>
      </div>
      <NextStepChoices nextStep={nextStep} text="" disabled onPick={noPick} onAside={noPick} />
    </div>
  );
}
