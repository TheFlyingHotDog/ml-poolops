import dotenv from 'dotenv';

/**
 * Returns `true` only in non-packaged local development mode.
 * Packaged Electron builds (`ML_POOLOPS_PACKAGED === '1'`) and production runs
 * (`NODE_ENV === 'production'`) must NEVER load arbitrary `.env` files from `cwd`
 * after Electron scrubs the child environment.
 */
export function shouldLoadDotenv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ML_POOLOPS_PACKAGED !== '1' && env.NODE_ENV !== 'production';
}

if (shouldLoadDotenv(process.env)) {
  dotenv.config();
}
