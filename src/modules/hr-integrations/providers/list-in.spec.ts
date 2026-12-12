import { HrError } from './errors';
import { listIn } from './types';

describe('reading the list out of an HR system answer, whatever its wrapping', () => {
  const people = [{ id: 1 }, { id: 2 }];
  it('takes a bare list, a wrapped list, and a list wrapped twice', () => {
    expect(listIn(people, 'employees', 'X')).toEqual(people);
    expect(listIn({ employees: people, paging: {} }, 'employees', 'X')).toEqual(people);
    expect(listIn({ data: people }, 'employees', 'X')).toEqual(people);
    expect(listIn({ data: { employees: people } }, 'employees', 'X')).toEqual(people);
  });
  it('an empty answer is no people', () => {
    expect(listIn(null, 'employees', 'X')).toEqual([]);
    expect(listIn('', 'employees', 'X')).toEqual([]);
    expect(listIn({ employees: [] }, 'employees', 'X')).toEqual([]);
  });
  it('any other shape is a clear error, never a silent "0 people"', () => {
    expect(() => listIn({ members: people }, 'employees', 'Workable')).toThrow(HrError);
    expect(() => listIn({ employees: 'nope' }, 'employees', 'X')).toThrow(HrError);
    try { listIn(42, 'employees', 'Breathe HR'); } catch (e) { expect((e as HrError).view.title).toBe('Breathe HR answered in a way we did not expect'); }
  });
});
