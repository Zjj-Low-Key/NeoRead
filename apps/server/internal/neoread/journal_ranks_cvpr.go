package neoread

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

type cvprRankVenue uint8

const (
	cvprRankUnrelated cvprRankVenue = iota
	cvprRankMain
	cvprRankCompanion
)

var (
	cvprRankHint       = regexp.MustCompile(`(?i)cvpr|pattern`)
	cvprCompactYear   = regexp.MustCompile(`(?i)\b(cvprw?)(?:(?:19|20)[0-9]{2}|[[:space:]]*'[0-9]{2})\b`)
	cvprYearPrefix    = regexp.MustCompile(`(?i)\b(?:19|20)[0-9]{2}(cvprw?)\b`)
	cvprMainTrack     = regexp.MustCompile(` (?:main|main conference|main track|main proceedings)$`)
	cvprRankFamily    = regexp.MustCompile(`\b(?:cvprw?|computer vision and pattern recognition)\b`)
	cvprCompanionName = regexp.MustCompile(`\b(?:cvprw|cvpr w|workshops?|findings|demos?|demonstrations?|tutorials?|challenges?|competitions?|doctoral consortium|short papers?|technical briefs?|summary|summaries)\b`)
	cvprWorkshopDOI   = regexp.MustCompile(`(?i)^10\.1109/cvprw[0-9.]`)
	cvprWorkshopURL   = regexp.MustCompile(`(?i)^https?://openaccess\.thecvf\.com/(?:content/CVPR[0-9]{4}W(?:[/#?]|$)|content_cvpr_[0-9]{4}_workshops/|CVPR[0-9]{4}_workshops(?:[/#?]|$))`)
)

func cvprRankName(name string) string {
	name = strings.Map(func(r rune) rune {
		switch {
		case r == '’' || r == '‘':
			return '\''
		case r > unicode.MaxASCII && (unicode.IsPunct(r) || unicode.IsSpace(r) || r == '∕'):
			return ' '
		default:
			return r
		}
	}, name)
	name = cvprCompactYear.ReplaceAllString(name, "$1")
	name = cvprYearPrefix.ReplaceAllString(name, "$1")
	return normalizeConferenceName(name)
}

func classifyCVPRRankVenue(name string) cvprRankVenue {
	if !cvprRankHint.MatchString(name) {
		return cvprRankUnrelated
	}
	normalized := cvprRankName(name)
	if i, ok := conferenceIndex[cvprMainTrack.ReplaceAllString(normalized, "")]; ok && i >= 0 && conferenceCatalog[i].Abbreviation == "CVPR" {
		return cvprRankMain
	}
	if cvprRankFamily.MatchString(normalized) {
		return cvprRankCompanion
	}
	return cvprRankUnrelated
}

func isCVPRCompanion(metadata PaperMetadata, short string) bool {
	// Bibliographic providers can abbreviate workshop proceedings to the main
	// title. An explicit track or workshop identifier contradicts that title.
	return cvprCompanionName.MatchString(cvprRankName(short)) ||
		cvprWorkshopDOI.MatchString(NormalizeDOI(metadata.DOI)) ||
		cvprWorkshopURL.MatchString(metadata.URL)
}

func (venue cvprRankVenue) apply(result journalRankResult) journalRankResult {
	switch venue {
	case cvprRankMain:
		if !slices.ContainsFunc(result.Badges, func(badge journalRankBadge) bool { return badge.Key == "ccf" }) {
			// CCF's 2026 directory (seventh edition), Artificial Intelligence,
			// A category, row 4. The badge is a venue rank, not the paper year.
			// https://www.ccf.org.cn/Academic_Evaluation/By_category/
			result.Badges = append([]journalRankBadge{{Key: "ccf", Name: "CCF", Value: "A"}}, result.Badges...)
			result.Status = "found"
		}
	case cvprRankCompanion:
		isCCF := func(badge journalRankBadge) bool {
			return strings.EqualFold(badge.Key, "ccf") || strings.EqualFold(badge.Name, "CCF")
		}
		if slices.ContainsFunc(result.Badges, isCCF) {
			// The singleflight result may be shared with readers of the raw
			// venue. Never modify its underlying slice.
			result.Badges = slices.DeleteFunc(slices.Clone(result.Badges), isCCF)
			if len(result.Badges) == 0 {
				result.Status = "notFound"
			}
		}
	}
	return result
}
