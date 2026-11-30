export const inspectMatcherPeople = 612;
export const inspectMatcherScores = [92.5, 85, 77.5, 65, 50] as const;
export const inspectMatcherRawMarker = 'SYNTHETIC-SOURCE-TEXT ';

export function createInspectMatcherFixture() {
  const rawText = inspectMatcherRawMarker.repeat(840);
  const people = Array.from({ length: inspectMatcherPeople }, (_, index) => {
    const position = index + 1;
    return {
      input_record: {
        input_id: 'person-' + String(position).padStart(6, '0'),
        position,
        person: { vorname: 'Given ' + position, herkunftsname: 'Place ' + (index % 17) },
        roheintrag: rawText,
        fundstellen: [{ bandnummer: '1', seiten: String(position) }],
        aemter: [{ bezeichnung: 'Office', dioezese: 'Region ' + (index % 7) }],
      },
      candidates: inspectMatcherScores.map((score, offset) => ({
        rank: offset + 1,
        candidate: {
          database_person_id: position * 10 + offset,
          gsn_numbers: ['synthetic-' + position + '-' + offset],
        },
        match_score: score,
        components: [
          { key: 'name', score: score / 2 },
          { key: 'office', score: score / 2 },
        ],
        contributions: [
          { source: 'name', value: score / 2 },
          { source: 'office', value: score / 2 },
        ],
        ...(index % 4 === 0 ? { conflicts: [{ code: 'synthetic' }] } : {}),
      })),
      rank_margin: 7.5,
    };
  });
  return {
    path: 'matcher-export.json',
    content: JSON.stringify(
      {
        input: { source_provenance: { format: 'text', raw_content: rawText.repeat(18) } },
        database: { person_count: inspectMatcherPeople * 5 },
        matcher_version: 'fixture',
        people,
        metrics: { metrics: [{ key: 'input_records', value: inspectMatcherPeople }] },
      },
      null,
      2,
    ),
  };
}
