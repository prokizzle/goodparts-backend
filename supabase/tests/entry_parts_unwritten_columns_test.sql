-- GOO-929: entry_parts carried six detail columns no code path ever wrote. On 2026-10-02 every one
-- of the 194 production rows (since 2026-06-24) had confidence and intensity null, and emotions,
-- behaviors, strategies and sensations empty, under both model eras. Columns that always read empty
-- mislead every reader (the account export, the ChatGPT connector, any future UI), and keeping
-- slots for derived emotional data nobody collects is the opposite of data minimisation. They are
-- dropped; the columns that ARE written stay.
begin;
select plan(9);

select hasnt_column('public', 'entry_parts', 'confidence', 'confidence is gone');
select hasnt_column('public', 'entry_parts', 'intensity', 'intensity is gone');
select hasnt_column('public', 'entry_parts', 'emotions', 'emotions is gone');
select hasnt_column('public', 'entry_parts', 'behaviors', 'behaviors is gone');
select hasnt_column('public', 'entry_parts', 'strategies', 'strategies is gone');
select hasnt_column('public', 'entry_parts', 'sensations', 'sensations is gone');
select has_column('public', 'entry_parts', 'sentiment', 'sentiment, which analyze writes, stays');
select has_column('public', 'entry_parts', 'quote', 'quote, which analyze writes, stays');
select has_column('public', 'entry_parts', 'stance', 'stance, which analyze writes, stays');

select * from finish();
rollback;
