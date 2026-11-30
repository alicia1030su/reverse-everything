import path from 'node:path';
import { DynamicAnalysisEngine } from '@reverse/dynamic-analysis';
import { BinaryDiffCompareRunner, DynamicTraceRunner, ExperimentEngine, ExperimentStore, SymbolicSolveRunner } from '@reverse/experiments';
import { SymbolicExecutionEngine } from '@reverse/symbolic-execution';

export function createExperimentRuntime(dataDir: string): { store: ExperimentStore; engine: ExperimentEngine } {
  const store = new ExperimentStore(path.join(dataDir, 'experiments.sqlite'));
  const engine = new ExperimentEngine({
    store,
    runners: [
      new DynamicTraceRunner(new DynamicAnalysisEngine({ isolationRoot: path.join(dataDir, 'experiment-isolation') })),
      new SymbolicSolveRunner(new SymbolicExecutionEngine()),
      new BinaryDiffCompareRunner(),
    ],
  });
  return { store, engine };
}
