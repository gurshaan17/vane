import type { RoutingExplanation } from '@gateway/shared';
import {
  choiceReason,
  perMillionTokens,
  seconds,
  shortModel,
  taskReason,
  weightsReason,
} from './routing.js';

/** The panel behind a reply's "Why this model?" toggle. */
export function RoutingDetails({
  routing,
  model,
  cached,
  id,
}: {
  routing: RoutingExplanation;
  model?: string;
  cached?: boolean;
  id: string;
}) {
  const weights = weightsReason(routing);
  return (
    <div className="routing-details small" id={id}>
      <p>{choiceReason(routing, model)}</p>
      <p>{taskReason(routing)}</p>
      {weights && <p>{weights}</p>}
      {cached && (
        <p className="muted">
          This reply came from the cache, so no model was called this time.
        </p>
      )}
      {routing.candidates?.length ? (
        <table className="routing-table">
          <caption className="sr-only">Top-ranked models</caption>
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Score</th>
              <th scope="col">Quality</th>
              <th scope="col">Est. time</th>
              <th scope="col">List price / 1M</th>
            </tr>
          </thead>
          <tbody>
            {routing.candidates.map((c) => (
              <tr
                key={c.model}
                className={c.model === model ? 'chosen' : undefined}
              >
                <th scope="row">
                  {shortModel(c.model)}
                  {c.model === model && (
                    <span className="routing-chosen"> answered</span>
                  )}
                </th>
                <td>{c.score.toFixed(3)}</td>
                <td>{c.quality.toFixed(2)}</td>
                <td>{seconds(c.latencyMs)}</td>
                <td>{perMillionTokens(c.costPer1k)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {routing.placeholderQuality && (
        <p className="muted">
          Quality scores are set by the operator for now, not measured. Price is
          the average of input and output list prices.
        </p>
      )}
    </div>
  );
}
