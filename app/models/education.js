import Model, { attr, belongsTo } from '@ember-data/model';

export default class EducationModel extends Model {
  @attr('string') degree;
  // DateField on the api — a calendar date, not an instant. The
  // date-only transform keeps it a "YYYY-MM-DD" string end to end, so
  // nothing builds a Date at UTC midnight that then reads back a day
  // early under the PST policy in utils/tz.js. CC-296.
  @attr('date-only') issueDate;
  @attr('string') institution;
  @attr('string') major;
  @attr('string') minor;
  @belongsTo('resume', { async: true, inverse: 'educations' }) resume;
}
