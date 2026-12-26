import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { teacherCache, classCache, SimpleCache } from '../cache/index.js';
import {
  GetClassesRequest,
  Class,
  Staff,
  TeacherSchedule,
} from '../types/mindbody.js';
import {
  getWeekFromDate,
  getDayOfWeek,
  getDurationInMinutes,
} from '../utils/dates.js';
import { resolveReadTimeZone, siteDateString } from '../utils/siteTime.js';

function compareSiteLocalAsText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function wholeName(staff: Staff): string {
  return staff.Name || [staff.FirstName, staff.LastName].filter(Boolean).join(' ');
}

function isWholeNameMatch(staff: Staff, name: string): boolean {
  const wanted = name.toLowerCase();
  return wholeName(staff).toLowerCase() === wanted || `${staff.FirstName} ${staff.LastName}`.toLowerCase() === wanted;
}

export async function findTeacherByName(
  name: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = teacherCache
): Promise<Staff | null> {
  const cacheKey = `teacher:${name.toLowerCase()}`;
  const cached = cache.get<Staff>(cacheKey);

  if (cached) {
    return cached;
  }

  const { items: staffMembers } = await fetchAllPages<Staff>(client, '/staff/staff', {}, 'StaffMembers');

  const teacher = staffMembers.find((staff) => isWholeNameMatch(staff, name));

  if (teacher) {
    cache.set(cacheKey, teacher);
  }

  return teacher || null;
}

export async function getTeacherScheduleTool(
  teacherName: string,
  startDate?: string,
  endDate?: string,
  client: IMindbodyClient = mindbodyClient,
  teacherCacheOverride?: SimpleCache,
  classCacheOverride?: SimpleCache
): Promise<TeacherSchedule> {
  const tCache = teacherCacheOverride || teacherCache;
  const cCache = classCacheOverride || classCache;

  const teacher = await findTeacherByName(teacherName, client, tCache);
  
  if (!teacher) {
    throw new Error(`Teacher "${teacherName}" not found. Please check the spelling and try again.`);
  }

  const dateRange = startDate
    ? { start: startDate, end: endDate || getWeekFromDate(startDate).end }
    : getWeekFromDate(siteDateString(new Date(), await resolveReadTimeZone(client, cCache)));

  const cacheKey = `classes:${teacher.Id}:${dateRange.start}:${dateRange.end}`;
  let classes = cCache.get<Class[]>(cacheKey);

  if (!classes) {
    const request: GetClassesRequest = {
      StaffIds: [teacher.Id],
      StartDateTime: `${dateRange.start}T00:00:00`,
      EndDateTime: `${dateRange.end}T23:59:59`,
    };

    ({ items: classes } = await fetchAllPages<Class>(client, '/class/classes', { ...request }, 'Classes'));

    cCache.set(cacheKey, classes);
  }

  const formattedClasses = classes.map((cls) => ({
    id: cls.Id,
    name: cls.ClassDescription?.Name || '',
    startTime: cls.StartDateTime,
    endTime: cls.EndDateTime,
    duration: getDurationInMinutes(cls.StartDateTime, cls.EndDateTime),
    location: cls.Location?.Name || '',
    substitute: cls.Substitute,
    isCanceled: cls.IsCanceled,
    spotsAvailable: cls.MaxCapacity - cls.TotalBooked,
    totalSpots: cls.MaxCapacity,
  }));

  const summary = {
    byDay: {} as Record<string, number>,
    byLocation: {} as Record<string, number>,
    byClassType: {} as Record<string, number>,
  };

  formattedClasses.forEach((cls) => {
    if (!cls.isCanceled) {
      const day = getDayOfWeek(cls.startTime);
      summary.byDay[day] = (summary.byDay[day] || 0) + 1;

      summary.byLocation[cls.location] = (summary.byLocation[cls.location] || 0) + 1;

      summary.byClassType[cls.name] = (summary.byClassType[cls.name] || 0) + 1;
    }
  });

  formattedClasses.sort((a, b) => compareSiteLocalAsText(a.startTime, b.startTime));

  return {
    teacher: {
      id: teacher.Id,
      name: wholeName(teacher),
      email: teacher.Email,
    },
    dateRange,
    totalClasses: formattedClasses.filter(c => !c.isCanceled).length,
    classes: formattedClasses,
    summary,
  };
}
