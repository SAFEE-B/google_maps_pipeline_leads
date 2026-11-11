package gmaps_test

import (
	"context"
	"strings"
	"testing"

	"github.com/PuerkitoBio/goquery"
	"github.com/gosom/scrapemate"
	"github.com/stretchr/testify/require"

	"github.com/gosom/google-maps-scraper/gmaps"
)

// Result cards in the shapes Google Maps serves (captured from live searches):
// a star-rating aria-label when the place has reviews, the text "No reviews"
// when it has none.
const searchFeed = `<html><body><div role="feed">
<div jsaction="a">
  <a href="https://www.google.com/maps/place/Many" aria-label="Many"></a>
  <div>Many4.9(1,043)<span role="img" aria-label="4.9 stars 1,043 Reviews"></span>
  <span role="img" aria-label="Wheelchair accessible entrance"></span>Auto repair shop</div>
</div>
<div jsaction="a">
  <a href="https://www.google.com/maps/place/Four" aria-label="Four"></a>
  <div><span role="img" aria-label="4.0 stars 4 Reviews"></span></div>
</div>
<div jsaction="a">
  <a href="https://www.google.com/maps/place/Two" aria-label="Two"></a>
  <div><span role="img" aria-label="5.0 stars 2 Reviews"></span></div>
</div>
<div jsaction="a">
  <a href="https://www.google.com/maps/place/One" aria-label="One"></a>
  <div><span role="img" aria-label="3.0 stars 1 Review"></span></div>
</div>
<div jsaction="a">
  <a href="https://www.google.com/maps/place/None" aria-label="None"></a>
  <div>NoneNo reviewsCoworking space<span role="img" aria-label="Wheelchair accessible entrance"></span></div>
</div>
<div jsaction="a">
  <a href="https://www.google.com/maps/place/Unreadable" aria-label="Unreadable"></a>
  <div>layout we do not recognise</div>
</div>
</div></body></html>`

func placeURLs(t *testing.T, opts ...gmaps.GmapJobOptions) []string {
	t.Helper()

	doc, err := goquery.NewDocumentFromReader(strings.NewReader(searchFeed))
	require.NoError(t, err)

	job := gmaps.NewGmapJob("id", "en", "test", 10, false, "", 0, opts...)
	resp := &scrapemate.Response{URL: "https://www.google.com/maps/search/test", Document: doc}

	_, next, err := job.Process(context.Background(), resp)
	require.NoError(t, err)

	urls := make([]string, 0, len(next))
	for _, j := range next {
		urls = append(urls, j.GetURL())
	}

	return urls
}

func TestProcessWithoutMinReviewsKeepsEveryCard(t *testing.T) {
	require.Len(t, placeURLs(t), 6)
}

func TestProcessMinReviewsSkipsCardsBelowThreshold(t *testing.T) {
	urls := placeURLs(t, gmaps.WithMinReviews(4))

	require.ElementsMatch(t, []string{
		"https://www.google.com/maps/place/Many",
		"https://www.google.com/maps/place/Four",
		// A card that can't be read is still scraped, so a layout change on
		// Google's side can never silently drop leads.
		"https://www.google.com/maps/place/Unreadable",
	}, urls)
}
