export const BLOCKS_PER_EMISSION_YEAR = 262_800;

// Mintlayer Mainnet 10-year PoS block subsidy schedule (ML per block)
export const MINTLAYER_EMISSION_SCHEDULE_ML = [
  202, // Year 1:  0 - 262,799
  151, // Year 2:  262,800 - 525,599
  113, // Year 3:  525,600 - 788,399
  85,  // Year 4:  788,400 - 1,051,199
  64,  // Year 5:  1,051,200 - 1,313,999
  48,  // Year 6:  1,314,000 - 1,576,799
  36,  // Year 7:  1,576,800 - 1,839,599
  27,  // Year 8:  1,839,600 - 2,102,399
  20,  // Year 9:  2,102,400 - 2,365,199
  15,  // Year 10: 2,365,200 - 2,627,999
] as const;

export function getBlockRewardMl(blockHeight: number): number {
  if (!Number.isFinite(blockHeight) || blockHeight < 0) {
    return MINTLAYER_EMISSION_SCHEDULE_ML[0];
  }
  const yearIndex = Math.floor(blockHeight / BLOCKS_PER_EMISSION_YEAR);
  return yearIndex < MINTLAYER_EMISSION_SCHEDULE_ML.length
    ? MINTLAYER_EMISSION_SCHEDULE_ML[yearIndex]
    : 0;
}

/**
 * Exact average ML/block across a span [startHeight, startHeight + blockCount - 1],
 * splitting precisely at any 262,800-block emission reduction boundary.
 */
export function getAverageBlockRewardOverSpan(startHeight: number, blockCount: number): number {
  if (!Number.isFinite(startHeight)) {
    return startHeight === Infinity ? 0 : getBlockRewardMl(startHeight);
  }
  if (!Number.isFinite(blockCount) || blockCount <= 0) {
    return getBlockRewardMl(startHeight);
  }
  const totalBlocks = Math.floor(blockCount);
  if (totalBlocks <= 0) return getBlockRewardMl(startHeight);

  let remaining = totalBlocks;
  let cursor = Math.max(0, Math.floor(startHeight));
  let totalMl = 0;

  while (remaining > 0) {
    const yearIndex = Math.floor(cursor / BLOCKS_PER_EMISSION_YEAR);
    if (yearIndex >= MINTLAYER_EMISSION_SCHEDULE_ML.length) {
      break;
    }
    const reward = MINTLAYER_EMISSION_SCHEDULE_ML[yearIndex];
    const nextBoundary = (yearIndex + 1) * BLOCKS_PER_EMISSION_YEAR;
    const blocksInTier = Math.min(remaining, nextBoundary - cursor);
    totalMl += blocksInTier * reward;
    cursor += blocksInTier;
    remaining -= blocksInTier;
  }

  return totalMl / totalBlocks;
}