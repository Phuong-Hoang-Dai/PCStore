package handler

import (
	"net/http"

	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/configs"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/logger"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/metrics"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/service"
	"github.com/gin-gonic/gin"
)

// SetupHttp returns a ready-to-run *http.Server (started/stopped by the caller for graceful
// shutdown). The routes are the same as search_service's.
func SetupHttp(searchService service.SearchService) *http.Server {
	searchHandler := NewSearchHandler(searchService)

	// gin.New instead of gin.Default: logger.Middleware replaces gin's text request log.
	r := gin.New()
	r.Use(logger.Middleware(), gin.Recovery())
	metrics.Serve()
	r.Use(metrics.Middleware())

	r.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	products := r.Group("/search/products")
	{
		products.POST("", searchHandler.IndexProduct())       // insert one product
		products.POST("/bulk", searchHandler.IndexProducts()) // insert many products
		products.DELETE("/:id", searchHandler.DeleteProduct())
		products.POST("/search", searchHandler.Search())             // full-text search + filters
		products.POST("/autocomplete", searchHandler.AutoComplete()) // autocomplete
	}

	return &http.Server{
		Addr:    ":" + configs.Cfg.Port,
		Handler: r,
	}
}
