import { NotFoundPage } from "@/components/NotFoundPage";

/**
 * The site's 404, inside the layout. A bill page that calls notFound() (a bill not loaded yet)
 * lands here too, with a link to the bill on Congress.gov.
 */
export default function NotFound() {
  return <NotFoundPage />;
}
