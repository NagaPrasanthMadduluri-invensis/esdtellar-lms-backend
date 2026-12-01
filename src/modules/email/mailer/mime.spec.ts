import { parseAttachments } from '../email-render.service';
import { composeMime } from './mime';

describe('composeMime attachments (0078)', () => {
  const base = { to: 'a@example.test', subject: 'Booked', html: '<p>Hi</p>', text: 'Hi' };

  it('adds a calendar part beside the text and HTML', async () => {
    const raw = (await composeMime({
      mail: {
        ...base,
        attachments: [{
          filename: 'negotiation.ics',
          contentType: 'text/calendar; charset=utf-8; method=PUBLISH',
          content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
        }],
      },
      from: 'noreply@example.test', fromName: 'Spectra LMS', messageId: 'm1',
    })).toString('utf8');
    expect(raw).toMatch(/Content-Type: multipart\/mixed/i);
    expect(raw).toMatch(/Content-Type: text\/calendar/i);
    expect(raw).toContain('filename=negotiation.ics');
  });

  it('stays a plain alternative message with no attachment', async () => {
    const raw = (await composeMime({ mail: base, from: 'noreply@example.test', fromName: '', messageId: 'm2' })).toString('utf8');
    expect(raw).not.toMatch(/multipart\/mixed/i);
  });

  it('reads stored attachments defensively', () => {
    const good = { filename: 'a.ics', contentType: 'text/calendar', content: 'X' };
    expect(parseAttachments([good])).toEqual([good]);
    expect(parseAttachments(JSON.stringify([good]))).toEqual([good]);
    expect(parseAttachments('not json')).toEqual([]);
    expect(parseAttachments(null)).toEqual([]);
    expect(parseAttachments([{ filename: '', contentType: 'x', content: 'y' }, 7])).toEqual([]);
  });
});
