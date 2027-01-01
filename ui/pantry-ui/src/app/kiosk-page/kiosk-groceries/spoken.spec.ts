import { understand } from './spoken';

describe('understand', () => {
    const today = new Date(2027, 0, 1);
    const say = (text: string) => JSON.stringify(understand(text, today));
    const cases: [string, unknown][] = [
        ['Freezer.', [{ kind: 'place', place: 'freezer' }]],
        ['Put it in the freezer.', [{ kind: 'place', place: 'freezer' }]],
        ['That goes in the fridge', [{ kind: 'place', place: 'fridge' }]],
        ['Freezer, three of them.', [{ kind: 'place', place: 'freezer' }, { kind: 'count', count: 3 }]],
        ['Three in the pantry', [{ kind: 'count', count: 3 }, { kind: 'place', place: 'pantry' }]],
        ['Three of them.', [{ kind: 'count', count: 3 }]],
        ['There are 12', [{ kind: 'count', count: 12 }]],
        ['Make it twenty-four', [{ kind: 'count', count: 24 }]],
        ['Two more', [{ kind: 'more', count: 2 }]],
        ['Add two more', [{ kind: 'more', count: 2 }]],
        ['Everything goes in the freezer.', [{ kind: 'all', place: 'freezer' }]],
        ['All to the freezer', [{ kind: 'all', place: 'freezer' }]],
        ['Undo.', [{ kind: 'undo' }]],
        ['Take that back out', [{ kind: 'undo' }]],
        ['I’m done', [{ kind: 'done' }]],
        ['That’s everything.', [{ kind: 'done' }]],
        ['Expires March third.', [{ kind: 'date', date: '2027-03-03' }]],
        ['Expires March 3rd, 2028', [{ kind: 'date', date: '2028-03-03' }]],
        ['It expires on December twenty-first', [{ kind: 'date', date: '2027-12-21' }]],
        ['Good until 3/15/28', [{ kind: 'date', date: '2028-03-15' }]],
        ['Use by tomorrow', [{ kind: 'date', date: '2027-01-02' }]],
        ['Expires in two weeks', [{ kind: 'date', date: '2027-01-15' }]],
        ['Freezer, expires June 1st', [{ kind: 'place', place: 'freezer' }, { kind: 'date', date: '2027-06-01' }]],
        ['Add bananas', [{ kind: 'add', name: 'bananas', count: 1 }]],
        ['Add three avocados to the fridge', [{ kind: 'add', name: 'avocados', count: 3, place: 'fridge' }]],
        ['Two pounds of chicken thighs.', [{ kind: 'add', name: 'chicken thighs', count: 1, grams: 907 }]],
        ['Add a pound and a half of ground beef', [{ kind: 'add', name: 'ground beef', count: 1, grams: 680 }]],
        ['One and a half pounds of ground beef', [{ kind: 'add', name: 'ground beef', count: 1, grams: 680 }]],
        ['1.5 pounds of ground beef in the freezer', [{ kind: 'add', name: 'ground beef', count: 1, grams: 680, place: 'freezer' }]],
        ['That’s wrong, it’s the oat milk.', [{ kind: 'name', name: 'oat milk' }]],
        // The rest of the kitchen
        ['That’s wrong.', null],
        ['Thank you.', null],
        ['', null],
        ['Can you get the milk out of the freezer?', null],
        ['The kids left it in the freezer', null],
        ['Three kids are coming over', null],
        ['I need two', null],
        ['Expires', null],
        ['Expires February 30th', null],
        ['Did you put it in the freezer?', null],
        ['Mom, can I have a snack?', null],
        ['We got home at five', null],
        ['Two minutes', null],
        ['Zero', null],
    ];
    for (const [said, expected] of cases) {
        it(`“${said}”`, () => expect(say(said)).toBe(JSON.stringify(expected)));
    }
});
