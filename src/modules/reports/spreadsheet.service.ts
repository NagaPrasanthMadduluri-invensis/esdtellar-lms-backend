import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import * as XLSX from 'xlsx';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type Cell = string | number | null;

/**
 * Excel refuses a sheet name over 31 characters or containing any of
 * `[]:*?/\\`, and refuses a workbook with two sheets of the same name — so a
 * report title goes through here rather than straight onto the tab. Both
 * happen with real data: "Individual report — Priya Raghunathan" is 38
 * characters, and a comparison can produce two sections whose titles differ
 * only past the cut.
 */
function sheetName(title: string, workbook: XLSX.WorkBook): string {
  const base = title.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Report';
  if (!workbook.SheetNames.includes(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const suffix = ` (${n})`;
    const candidate = base.slice(0, 31 - suffix.length) + suffix;
    if (!workbook.SheetNames.includes(candidate)) return candidate;
  }
  return base.slice(0, 28) + '...';
}

/**
 * Builds and streams .xlsx files. Isolated from the analytics query layer so
 * the reporting endpoints stay about data and this stays about presentation.
 */
@Injectable()
export class SpreadsheetService {
  /** Writes a workbook buffer to the response with download headers. */
  send(response: Response, buffer: Buffer, filename: string): void {
    response
      .status(200)
      .setHeader('Content-Type', XLSX_MIME)
      .setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      // Without this the browser hides Content-Disposition from the page's own
      // JavaScript — CORS exposes only a handful of headers by default, and
      // the API is a different origin from the UI. The server was naming every
      // file carefully and the fetch that saved it could not read the name, so
      // downloads landed under whatever fallback the caller had hardcoded.
      .setHeader('Access-Control-Expose-Headers', 'Content-Disposition')
      .setHeader('Cache-Control', 'no-store')
      .send(buffer);
  }

  /**
   * The bulk-learner template, built for ONE organization so its Location and
   * Job Level columns can be filled with values the import will actually accept.
   *
   * Location and Job Level are a CLOSED, per-tenant list (0031): the import
   * refuses any value not on it, matching case-insensitively but storing the
   * list's own spelling. So the template carries a second "Valid Values" sheet
   * listing every option exactly as it must be typed, the instruction row points
   * at it, and the sample rows use the org's real first values rather than a
   * guessed "Bangalore" that may not be how this tenant spells it.
   *
   * MANAGER EMAIL, not manager name: a name is ambiguous the moment an org has
   * two people called Priya, and a spreadsheet cannot carry a user id. The admin
   * types the unambiguous address; the upload preview resolves it to a name
   * before anything is written. Optional.
   *
   * There is NO Password column (2026-11-18): every imported person sets
   * their own from the welcome email, so the file never carries a credential.
   */
  buildLearnerUploadTemplate(options?: {
    departments?: string[];
    locations?: string[];
    jobLevels?: string[];
  }): Buffer {
    const departments = options?.departments ?? [];
    const locations = options?.locations ?? [];
    const jobLevels = options?.jobLevels ?? [];
    const workbook = XLSX.utils.book_new();

    const sampleLocation = locations[0] ?? '';
    const sampleJobLevel = jobLevels[0] ?? '';
    const altLocation = locations[1] ?? locations[0] ?? '';
    const altJobLevel = jobLevels[1] ?? jobLevels[0] ?? '';
    const dept = (i: number) => departments[i] ?? departments[0] ?? '';

    const sheet = XLSX.utils.aoa_to_sheet([
      [
        'Instructions: one learner per row. Each person is emailed a link to set their own password, so there is no password column. '
        + 'Manager Email is optional: enter the EMAIL ADDRESS of an existing active user, not their name, or leave it blank. '
        + 'Department, Location and Job Level must match the "Valid Values" sheet exactly (see the second tab).',
        '', '', '', '', '', '', '', '',
      ],
      ['Employee ID', 'First Name', 'Last Name', 'Email', 'Department', 'Location', 'Job Role', 'Job Level', 'Manager Email'],
      ['EMP-001', 'Alice', 'Johnson', 'alice@company.com', dept(0), sampleLocation, 'Software Engineer', sampleJobLevel, 'priya.n@company.com'],
      ['EMP-002', 'Bob', 'Smith', 'bob@company.com', dept(1), altLocation, 'Sales Manager', altJobLevel, 'priya.n@company.com'],
      ['EMP-003', 'Carol', 'Williams', 'carol@company.com', dept(2), sampleLocation, 'HR Coordinator', sampleJobLevel, ''],
    ]);

    sheet['!cols'] = [
      { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 32 }, { wch: 18 },
      { wch: 18 }, { wch: 24 }, { wch: 18 }, { wch: 32 },
    ];
    sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 8 } }];
    XLSX.utils.book_append_sheet(workbook, sheet, 'Learner Upload');

    /*
     * A second sheet listing the exact spellings. Independent columns, so
     * the longer list is not padded against the shorter one. An empty list says
     * so in words rather than leaving a blank column that reads as a glitch:
     * a tenant Edstellar has not given branch locations genuinely has none.
     */
    const rows = Math.max(departments.length, locations.length, jobLevels.length, 1);
    const validValues: string[][] = [['Valid Departments', 'Valid Locations', 'Valid Job Levels']];
    for (let i = 0; i < rows; i++) {
      validValues.push([
        departments[i] ?? (i === 0 && departments.length === 0 ? '(none set up yet)' : ''),
        locations[i] ?? (i === 0 && locations.length === 0 ? '(none set up yet)' : ''),
        jobLevels[i] ?? (i === 0 && jobLevels.length === 0 ? '(none set up yet)' : ''),
      ]);
    }
    const ref = XLSX.utils.aoa_to_sheet(validValues);
    ref['!cols'] = [{ wch: 28 }, { wch: 28 }, { wch: 28 }];
    XLSX.utils.book_append_sheet(workbook, ref, 'Valid Values');

    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  buildReportWorkbook(input: {
    progressRows: Cell[][];
    deptRows: Cell[][];
    leaderRows: Cell[][];
    assignRows: Cell[][];
  }): Buffer {
    const workbook = XLSX.utils.book_new();

    this.appendSheet(
      workbook,
      'Learner Progress Report',
      'EDSTELLAR LMS — LEARNER PROGRESS REPORT',
      ['#', 'Employee ID', 'Full Name', 'Department', 'Manager', 'Email',
       'Course Name', 'Assigned On', 'Due Date', 'Status', 'Progress %',
       'Assessment Score', 'Pass / Fail', 'Time Spent'],
      input.progressRows,
      [4, 10, 22, 16, 18, 28, 38, 14, 12, 14, 12, 16, 12, 12],
    );

    this.appendSheet(
      workbook,
      'Department Analytics',
      'DEPARTMENT-WISE TRAINING ANALYTICS',
      ['Department', 'Manager', 'Total Learners', 'Completed', 'In Progress',
       'Not Started / Failed', 'Completion Rate %', 'Avg Score %'],
      input.deptRows,
      [20, 18, 15, 12, 14, 20, 18, 12],
    );

    this.appendSheet(
      workbook,
      'Leaderboard & Top Scorers',
      'ASSESSMENT LEADERBOARD',
      ['Rank', 'Employee ID', 'Name', 'Department', 'Score %', 'Grade'],
      input.leaderRows,
      [6, 12, 24, 18, 10, 8],
    );

    this.appendSheet(
      workbook,
      'Assignment Tracker',
      'COURSE ASSIGNMENT & COMPLIANCE TRACKER',
      ['Employee ID', 'Full Name', 'Department', 'Manager', 'Course Assigned',
       'Assigned On', 'Due Date', 'Status', 'Days Overdue / Remaining'],
      input.assignRows,
      [12, 22, 16, 18, 38, 14, 12, 14, 22],
    );

    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /**
   * The Reports builder's output as a workbook — one sheet per report section,
   * so a Group report covering three types downloads as three tabs rather than
   * three tables stacked in one.
   *
   * Each sheet carries the same three blocks the screen shows, in the same
   * order: the title and window, the KPI summary, then the table. Somebody
   * reading the file a month later needs to know what was asked for, not just
   * what came back — a bare grid of numbers with no window on it cannot be
   * checked against anything.
   */
  buildInsightsWorkbook(input: {
    heading: string;
    window: string;
    person?: { label: string; value: string }[];
    reports: {
      key: string;
      title: string;
      kpis: { label: string; value: string }[];
      columns: string[];
      rows: (string | number)[][];
      breakdown?: { label: string; columns: string[]; rows: (string | number)[][]; total: (string | number)[] };
    }[];
  }): Buffer {
    const workbook = XLSX.utils.book_new();

    for (const report of input.reports) {
      const aoa: Cell[][] = [
        [report.title],
        [`${input.heading} · ${input.window}`],
        [`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`],
        [],
      ];

      if (input.person?.length) {
        for (const field of input.person) aoa.push([field.label, field.value]);
        aoa.push([]);
      }

      aoa.push(['SUMMARY']);
      for (const kpi of report.kpis) aoa.push([kpi.label, kpi.value]);
      aoa.push([]);

      if (report.breakdown) {
        aoa.push([`BY ${report.breakdown.label.toUpperCase()}`]);
        aoa.push(report.breakdown.columns);
        for (const row of report.breakdown.rows) aoa.push([...row]);
        aoa.push([...report.breakdown.total]);
        aoa.push([]);
      }

      aoa.push(report.columns);
      for (const row of report.rows) aoa.push([...row]);

      const sheet = XLSX.utils.aoa_to_sheet(aoa);
      sheet['!cols'] = report.columns.map((header, i) => ({
        // Widen to whatever the widest cell in the column actually is, within
        // reason. A fixed width truncates a course name and leaves a date
        // column three times wider than it needs to be.
        wch: Math.min(
          48,
          Math.max(
            12,
            header.length + 2,
            ...report.rows.map((r) => String(r[i] ?? '').length + 2),
          ),
        ),
      }));

      XLSX.utils.book_append_sheet(workbook, sheet, sheetName(report.title, workbook));
    }

    // A workbook with no sheet is not a valid .xlsx, and "no report matched"
    // must arrive as a readable file rather than a corrupt download.
    if (input.reports.length === 0) {
      const sheet = XLSX.utils.aoa_to_sheet([
        [input.heading],
        [input.window],
        [],
        ['That selection produced no report. Widen the time period or clear a filter.'],
      ]);
      sheet['!cols'] = [{ wch: 76 }];
      XLSX.utils.book_append_sheet(workbook, sheet, 'No results');
    }

    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /**
   * A manager's team report — one sheet, the same rows their screen shows.
   *
   * Rebuilt from the service rather than serialised from the browser's copy,
   * so the file can never describe a different team from the one they were
   * looking at. Same reason the reports exports rebuild through their own
   * builders (§10.12).
   */
  buildTeamWorkbook(input: {
    managerName: string;
    generatedAt: string;
    monthlyGoal: number;
    summary: Cell[][];
    rows: Cell[][];
  }): Buffer {
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      [`TEAM LEARNING REPORT — ${input.managerName}`],
      [`Generated ${input.generatedAt} · monthly goal ${input.monthlyGoal}h`],
      [],
      ...input.summary,
      [],
      ['Member', 'Department', 'Job role', 'Status', 'Courses assigned',
       'Courses completed', 'Progress %', 'Best score %', 'Passed',
       `Hours this month (goal ${input.monthlyGoal}h)`, 'Hours all time',
       'Last active'],
      ...input.rows,
    ]);
    sheet['!cols'] = [22, 18, 22, 14, 16, 18, 12, 13, 9, 24, 15, 14].map(
      (wch) => ({ wch }),
    );
    XLSX.utils.book_append_sheet(workbook, sheet, 'Team Learning');
    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  private appendSheet(
    workbook: XLSX.WorkBook,
    name: string,
    title: string,
    headers: string[],
    rows: Cell[][],
    widths: number[],
  ): void {
    const sheet = XLSX.utils.aoa_to_sheet([[title], headers, ...rows]);
    sheet['!cols'] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(workbook, sheet, name);
  }
}
