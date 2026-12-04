/**
 * training-log: the fine-tune data pipeline's extension side. Every local
 * decision (sentinel checks, game-agent rounds) appends one sample — the
 * state text, the question, the model's probabilities, and the outcome —
 * into a capped chrome.storage list. `exportTrainingJsonl` renders the
 * JSONL the offline Mac fine-tune flow consumes (batch 291: the labeling
 * and training steps live outside the extension).
 *
 * @module chrome-training-log
 */

/** The storage key of the capped sample list. */
export const TRAINING_KEY = 'dsh-sentinel-training'

/** Sample cap (oldest dropped). 500 samples ≈ the fine-tune starter set. */
const TRAINING_CAP = 500

/** One fine-tune sample: what the model saw, was asked, and answered. */
export interface TrainingSample {
  ts: number
  kind: 'sentinel' | 'game'
  /** The target/game page the state came from. */
  url: string
  question: string
  /** The extracted state text (capped — this IS the fine-tune input). */
  stateText: string
  /** The local model's action probabilities (sentinel noul / game choice). */
  answerProb?: number
  escalateProb?: number
  chosenKey?: string
  chosenProb?: number
  /** The engine's outcome row (quiet-hash quiet-decision escalated / played). */
  status: string
}

/** The storage subset the log needs. */
export interface TrainingStorage {
  storageGet(keys: string[]): Promise<Record<string, unknown>>
  storageSet(items: Record<string, unknown>): Promise<void>
}

/** Read the sample list, newest first. */
export async function listTrainingSamples(storage: TrainingStorage): Promise<TrainingSample[]> {
  try {
    const stored = await storage.storageGet([TRAINING_KEY])
    const value = stored[TRAINING_KEY]
    if (Array.isArray(value)) return value as TrainingSample[]
  } catch {
    // Absent list starts empty.
  }
  return []
}

/** Append one sample (newest first, capped). */
export async function recordTrainingSample(storage: TrainingStorage, sample: TrainingSample): Promise<void> {
  const samples = await listTrainingSamples(storage)
  samples.unshift(sample)
  await storage.storageSet({ [TRAINING_KEY]: samples.slice(0, TRAINING_CAP) })
}

/**
 * Append the game outcome's rounds as one sample per played round.
 * @param storage - the storage face.
 * @param url - the game page the rounds were played on.
 * @param rounds - the played rounds.
 * @param question - the decision question every round asked the model.
 */
export async function recordGameTraining(
  storage: TrainingStorage,
  url: string,
  rounds: Array<{ stateSummary: string; actionText: string; engine: string; confidence?: number }>,
  question: string,
): Promise<void> {
  for (const round of rounds) {
    const sample: TrainingSample = {
      ts: Date.now(),
      kind: 'game',
      url,
      question: `${question}候选：${round.actionText}`,
      stateText: round.stateSummary,
      chosenKey: round.actionText,
      status: `played:${round.engine}`,
    }
    if (round.confidence !== undefined) sample.chosenProb = round.confidence
    await recordTrainingSample(storage, sample)
  }
}

/** Render the samples as JSONL (one sample object per line). */
export function renderTrainingJsonl(samples: readonly TrainingSample[]): string {
  return samples.map(sample => JSON.stringify(sample)).join('\n') + '\n'
}

/** The full export: newest-first JSONL. */
export async function exportTrainingJsonl(storage: TrainingStorage): Promise<string> {
  return renderTrainingJsonl(await listTrainingSamples(storage))
}

/** Reset the sample list (tests). */
export async function clearTrainingSamples(storage: TrainingStorage): Promise<void> {
  await storage.storageSet({ [TRAINING_KEY]: [] })
}
