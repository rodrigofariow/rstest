// The page evaluates this before the runner: rstest.config.mts prepends it to the runner entry.
const EVALUATIONS = '__freshModulesPageLivedEvaluations';
const evaluation = Number(Reflect.get(globalThis, EVALUATIONS) ?? 0) + 1;
Reflect.set(globalThis, EVALUATIONS, evaluation);

export const pageLivedEvaluation = evaluation;
