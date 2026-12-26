/** A control inside the row of one Account. */
export const inRow = (row: string, entityId: string, control?: string): string => `${row}@${entityId}${control ? ` > ${control}` : ''}`;
/** A target names test ids from the outer one to the inner one, and the Entity or the value of a row after @ where a list has many. */
export const selectorOf = (target: string): string => target.split(' > ').map(part => {
  const [id, entityId] = part.split('@');
  return `:is([data-testid=${JSON.stringify(id)}],[data-guide-target=${JSON.stringify(id)}])${entityId ? `:is([data-counterparty-id=${JSON.stringify(entityId)}],[data-value=${JSON.stringify(entityId)}])` : ''}`;
}).join(' ');
