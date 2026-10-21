# Build Plan
**Status:** Draft

## Global constraints

Keep tests isolated.

## Waves

### Task 1. Write tests
**Role:** dev
**Tier:** sol
**Wave:** 1
**Depends on:** none
**Files:** test/item.test.ts
**Covers:** S1, S2

### Task 2. Create item
- Role: dev
- Tier: sol
- Wave: 2
- Depends on: 1
- Files: src/item.ts
- Covers: S1

### Task 3. Delete item
**Role:** dev
**Tier:** sol
**Wave:** 2
**Depends on:** 1
**Files:** src/delete.ts
**Covers:** S2
