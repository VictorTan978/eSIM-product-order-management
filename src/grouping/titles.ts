/** Human-readable listing titles, e.g. "China Daily 1GB/2GB/3GB, 4–10 Days". */
export function listingTitle(input: {
  destinationName: string;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  dataLabels: string[];
  days: number[];
}): string {
  const { destinationName, productType, dataLabels, days } = input;
  const dayPart = days.length === 1 ? `${days[0]} Day${days[0] === 1 ? '' : 's'}` : `${days[0]}–${days.at(-1)} Days`;
  if (productType === 'DAILY_PACK') {
    if (dataLabels.length === 1 && dataLabels[0] === 'Unlimited') {
      return `${destinationName} eSIM Unlimited Data, ${dayPart}`;
    }
    return `${destinationName} eSIM ${dataLabels.join('/')} per Day, ${dayPart}`;
  }
  const data = dataLabels.length === 1 ? dataLabels[0] : `${dataLabels[0]}–${dataLabels.at(-1)}`;
  return `${destinationName} eSIM Data Plan ${data}, ${dayPart}`;
}
