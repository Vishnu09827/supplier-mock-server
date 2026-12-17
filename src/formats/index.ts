import cxml from './cxml';
import x12 from './x12';
import edifact from './edifact';
import type { FormatHandler, FormatName } from '../types';

const formats: Record<FormatName, FormatHandler> = { cxml, x12, edifact };
export default formats;
